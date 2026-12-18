#!/usr/bin/env node
/* Локальная панель Codex-коннектора: привязка устройства и отправка диагностики.
   Слушает только 127.0.0.1; секреты наружу не отдаёт. */

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { loadConfig, redactConfig } from './config.mjs';
import { readJson, writeJsonAtomic, nowIso, ensureDir, createLogger } from './store.mjs';

const args = process.argv.slice(2);
const option = (name, fallback = null) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
};
const configPath = path.resolve(option('config', 'config.json'));
const port = Number(option('port', process.env.HILOW_CODEX_PANEL_PORT || 47890));
const logger = createLogger('codex-panel');
let config = loadConfig(configPath);
const deviceFile = path.join(config.stateDir, 'device.json');
const sentFile = path.join(config.stateDir, 'diagnostics-sent.json');

function send(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': 'http://127.0.0.1' });
  res.end(text);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => { data += chunk; if (data.length > 256 * 1024) reject(new Error('тело запроса слишком велико')); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('некорректный JSON')); } });
    req.on('error', reject);
  });
}
function deviceStore() {
  const raw = readJson(deviceFile, null) || {};
  const devices = { ...(raw.devices || {}) };
  if (raw.deviceId && raw.connectionId && !devices[raw.connectionId]) {
    devices[raw.connectionId] = raw;
  }
  return { id: raw.id || null, devices };
}
function deviceFor(connectionId) {
  return deviceStore().devices[connectionId] || null;
}
function originOf(url) {
  try { return new URL(url).origin; } catch { return ''; }
}
function stateOf(connection) {
  return readJson(path.join(connection.stateDir, 'state.json'), {}) || {};
}

function rawConfig() {
  return readJson(configPath, null) || { stateDir: './state', connections: [] };
}
function saveConfig(raw) {
  writeJsonAtomic(configPath, raw);
  config = loadConfig(configPath);
}
function cleanTokenRef(value) {
  const ref = String(value || '').trim();
  if (!/^env:[A-Za-z_][A-Za-z0-9_]*$/.test(ref)) throw Object.assign(new Error('tokenRef — только env:ИМЯ_ПЕРЕМЕННОЙ'), { status: 400 });
  return ref;
}
function connectionFields(input, existing = {}) {
  const out = {};
  if (input.name !== undefined) {
    const name = String(input.name || '').trim();
    if (!name || name.length > 60) throw Object.assign(new Error('Имя подключения — 1..60 символов'), { status: 400 });
    out.name = name;
  }
  if (input.projectId !== undefined) out.projectId = String(input.projectId || '');
  if (input.subscriptions !== undefined) {
    const src = input.subscriptions && typeof input.subscriptions === 'object' ? input.subscriptions : {};
    out.subscriptions = { assign: src.assign !== false, mentions: src.mentions !== false, comments: Boolean(src.comments) };
  }
  if (input.mcpUrl !== undefined) {
    const url = String(input.mcpUrl || '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\/\S+\/mcp$/.test(url)) throw Object.assign(new Error('mcpUrl должен быть ссылкой http(s)://…/mcp'), { status: 400 });
    out.mcpUrl = url;
  }
  if (input.tokenRef !== undefined) out.tokenRef = cleanTokenRef(input.tokenRef);
  if (input.gate !== undefined) {
    if (!['read_only', 'auto', 'full'].includes(input.gate)) throw Object.assign(new Error('Gate: read_only, auto или full'), { status: 400 });
    if (input.gate === 'full' && !(input.fullConfirmed === true || existing.fullConfirmed === true)) throw Object.assign(new Error('full требует fullConfirmed: true'), { status: 400 });
    out.gate = input.gate;
    out.fullConfirmed = input.gate === 'full';
  }
  if (input.fullConfirmed !== undefined) out.fullConfirmed = Boolean(input.fullConfirmed);
  if (input.target && typeof input.target === 'object' && input.target.id) {
    out.target = { type: 'session', id: String(input.target.id) };
  }
  return out;
}

async function pair(body) {
  const code = String(body.code || '').trim();
  if (!code) throw Object.assign(new Error('нужен код привязки'), { status: 400 });
  const hilowUrl = String(body.hilowUrl || config.connections[0]?.mcpUrl || '').replace(/\/+$/, '');
  const origin = originOf(hilowUrl);
  if (!/^https?:\/\//.test(origin)) throw Object.assign(new Error('нужен адрес HiLow'), { status: 400 });
  const store = deviceStore();
  const baseId = store.id || crypto.randomUUID();
  const requestedConnection = body.connectionId ? String(body.connectionId) : '';
  const nativeId = requestedConnection ? `${baseId}:${requestedConnection}` : `${baseId}:${crypto.randomUUID()}`;
  const response = await fetch(origin + '/api/connector-devices/claim', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, device: { id: nativeId, name: os.hostname(), os: `${process.platform} ${os.release()}`, connectorVersion: '0.1.0' } })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(result.error || `claim HTTP ${response.status}`), { status: response.status });
  if (!result.deviceToken || !result.connectionId) throw Object.assign(new Error('claim не вернул deviceToken/connectionId'), { status: 502 });
  const devices = { ...store.devices };
  devices[result.connectionId] = { id: nativeId, deviceId: result.deviceId, deviceToken: result.deviceToken, connectionId: result.connectionId, hilowUrl: origin, pairedAt: nowIso() };
  writeJsonAtomic(deviceFile, { id: baseId, devices });
  return { deviceId: result.deviceId, connectionId: result.connectionId };
}

function sessions() {
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const file = path.join(home, 'session_index.jsonl');
  const list = [];
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)) {
      try {
        const item = JSON.parse(line);
        if (item?.id) list.push({ threadId: item.id, name: item.thread_name || '', updatedAt: item.updated_at || null });
      } catch { /* skip */ }
    }
  } catch { /* no index */ }
  return list.slice(-50).reverse();
}

function marksFor(connection, entry, dev) {
  const stages = [];
  const threadId = entry.thread || entry.target?.id || null;
  const common = {
    connectionId: dev.connectionId,
    deviceId: dev.deviceId,
    targetThreadId: threadId,
    eventId: entry.eventId,
    seq: entry.seq ?? null,
    manual: false,
    attempt: Number(entry.attempts || entry.attempt || 1),
    retryable: Boolean(entry.retryable)
  };
  if (entry.receivedAt) stages.push({ ...common, stage: 'received', at: entry.receivedAt, reasonCode: '', reason: '', evidence: { kind: 'journal', detail: 'accepted locally' } });
  if (entry.stage === 'route_unavailable' || entry.stage === 'failed') {
    stages.push({ ...common, stage: entry.stage, at: entry.lastAttemptAt || entry.queuedAt || entry.receivedAt || nowIso(), reasonCode: entry.reasonCode || '', reason: entry.reason || entry.lastError || '', retryable: entry.retryable !== false, evidence: { kind: 'journal', detail: entry.lastError || entry.reason || '' } });
  }
  if (entry.stage === 'appeared') {
    stages.push({ ...common, stage: 'appeared', at: entry.queuedAt || entry.receivedAt || nowIso(), reasonCode: '', reason: '', evidence: { kind: 'app_server', detail: `turnId=${entry.turnId || ''}` } });
  }
  return stages;
}

async function pushDiagnostics() {
  const sent = readJson(sentFile, {}) || {};
  /* Старые версии помечали ключ pending до запроса; такие отметки надо повторить. */
  for (const key of Object.keys(sent)) {
    if (sent[key]?.pending) delete sent[key];
  }
  let totalSent = 0;
  const allRejected = [];
  let lastError = null;
  for (const connection of config.connections) {
    const dev = deviceFor(connection.connectionId);
    if (!dev?.deviceToken || !dev?.connectionId) continue;
    const state = stateOf(connection);
    const marks = [];
    for (const entry of Object.values(state.deliveries || {})) {
      if (!entry?.eventId || entry.stage === 'queued_codex' || entry.stage === 'queued') continue;
      for (const mark of marksFor(connection, entry, dev)) {
        const key = `${mark.connectionId}|${mark.eventId}|${mark.stage}|${mark.attempt}`;
        if (!sent[key]) marks.push(mark);
      }
    }
    if (!marks.length) continue;
    for (let offset = 0; offset < marks.length; offset += 100) {
      const batch = marks.slice(offset, offset + 100);
      const response = await fetch(dev.hilowUrl + '/api/connector-devices/diagnostics', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + dev.deviceToken },
        body: JSON.stringify({ marks: batch })
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        lastError = result.error || `HTTP ${response.status}`;
        break;
      }
      const rejected = new Set((result.rejected || []).map((item) => item.index));
      batch.forEach((mark, index) => {
        const key = `${mark.connectionId}|${mark.eventId}|${mark.stage}|${mark.attempt}`;
        if (rejected.has(index)) {
          allRejected.push(result.rejected.find((item) => item.index === index));
        } else {
          sent[key] = { at: mark.at, acceptedAt: nowIso() };
        }
      });
      totalSent += result.accepted || 0;
    }
  }
  writeJsonAtomic(sentFile, sent);
  return { sent: totalSent, rejected: allRejected, ...(lastError ? { error: lastError } : {}) };
}

async function server(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const method = req.method || 'GET';
  if (method === 'OPTIONS') return send(res, 204, {});
  if (method === 'GET' && url.pathname === '/api/v1/status') {
    const devices = Object.values(deviceStore().devices).map((item) => ({ deviceId: item.deviceId, connectionId: item.connectionId, hilowUrl: item.hilowUrl }));
    return send(res, 200, {
      ok: true,
      device: devices[0] || null,
      devices,
      connections: config.connections.map((connection) => {
        const state = stateOf(connection);
        return {
          connectionId: connection.connectionId,
          name: connection.name || connection.connectionId,
          delivery: 'direct',
          target: connection.target,
          gate: connection.gate,
          enabled: connection.enabled,
          adapter: connection.adapter.kind,
          cursor: state.cursor ?? null,
          queue: Array.isArray(state.queue) ? state.queue.length : 0,
          lastPollAt: state.lastPollAt || null,
          lastSuccessAt: state.lastDeliveryAt || null,
          lastError: state.lastError || null,
          deliveries: Object.values(state.deliveries || {}).slice(-50)
        };
      })
    });
  }
  if (method === 'GET' && url.pathname === '/api/v1/connections') {
    return send(res, 200, { connections: redactConfig(config).connections });
  }
  if (method === 'POST' && url.pathname === '/api/v1/connections') {
    try {
      const body = await readBody(req);
      const connectionId = String(body.connectionId || '').trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,79}$/.test(connectionId)) throw Object.assign(new Error('Нужен connectionId'), { status: 400 });
      const raw = rawConfig();
      if ((raw.connections || []).some((item) => item.connectionId === connectionId)) throw Object.assign(new Error('connectionId уже есть'), { status: 409 });
      const fields = connectionFields(body);
      if (!fields.mcpUrl || !fields.tokenRef || !fields.target) throw Object.assign(new Error('Нужны mcpUrl, tokenRef env:ИМЯ и target'), { status: 400 });
      const connection = {
        connectionId,
        name: fields.name || connectionId,
        projectId: fields.projectId || '',
        subscriptions: fields.subscriptions || { assign: true, mentions: true, comments: false },
        mcpUrl: fields.mcpUrl,
        tokenRef: fields.tokenRef,
        target: fields.target,
        adapter: { kind: 'codex-app-server', command: String(body.command || process.env.CODEX_CLI || 'codex') },
        gate: fields.gate || 'read_only',
        fullConfirmed: Boolean(fields.fullConfirmed),
        enabled: false,
        poll: { timeoutSeconds: 20, limit: 100, minIntervalMs: 1000, backoffMaxMs: 60000 }
      };
      raw.connections = [...(raw.connections || []), connection];
      saveConfig(raw);
      return send(res, 201, { connection: redactConfig(config).connections.find((item) => item.connectionId === connectionId) });
    } catch (e) { return send(res, e.status || 500, { error: e.message }); }
  }
  if (method === 'PATCH' && /^\/api\/v1\/connections\/[^/]+$/.test(url.pathname)) {
    try {
      const id = decodeURIComponent(url.pathname.split('/').pop());
      const body = await readBody(req);
      const raw = rawConfig();
      const item = (raw.connections || []).find((entry) => entry.connectionId === id);
      if (!item) throw Object.assign(new Error('Подключение не найдено'), { status: 404 });
      Object.assign(item, connectionFields(body, item));
      saveConfig(raw);
      return send(res, 200, { connection: redactConfig(config).connections.find((entry) => entry.connectionId === id) });
    } catch (e) { return send(res, e.status || 500, { error: e.message }); }
  }
  if (method === 'POST' && /^\/api\/v1\/connections\/[^/]+\/(pause|enable|target)$/.test(url.pathname)) {
    try {
      const parts = url.pathname.split('/');
      const id = decodeURIComponent(parts[4]);
      const action = parts[5];
      const raw = rawConfig();
      const item = (raw.connections || []).find((entry) => entry.connectionId === id);
      if (!item) throw Object.assign(new Error('Подключение не найдено'), { status: 404 });
      if (action === 'pause') item.enabled = false;
      if (action === 'enable') item.enabled = true;
      if (action === 'target') {
        const body = await readBody(req);
        const threadId = String(body.threadId || body.target?.id || '').trim();
        if (!threadId) throw Object.assign(new Error('Нужен threadId'), { status: 400 });
        item.target = { type: 'session', id: threadId };
      }
      saveConfig(raw);
      return send(res, 200, { connection: redactConfig(config).connections.find((entry) => entry.connectionId === id) });
    } catch (e) { return send(res, e.status || 500, { error: e.message }); }
  }
  if (method === 'GET' && url.pathname === '/api/v1/sessions') return send(res, 200, { sessions: sessions() });
  if (method === 'GET' && url.pathname === '/api/v1/diagnostics') {
    const connectionId = url.searchParams.get('connectionId');
    const eventId = url.searchParams.get('eventId');
    const result = [];
    for (const connection of config.connections) {
      if (connectionId && connection.connectionId !== connectionId) continue;
      const state = stateOf(connection);
      for (const item of Object.values(state.deliveries || {})) {
        if (eventId && item.eventId !== eventId) continue;
        result.push({ connectionId: connection.connectionId, ...item });
      }
    }
    return send(res, 200, { diagnostics: result.slice(-200) });
  }
  if (method === 'POST' && url.pathname === '/api/v1/pair') {
    try { return send(res, 201, await pair(await readBody(req))); } catch (e) { return send(res, e.status || 500, { error: e.message }); }
  }
  if (method === 'POST' && url.pathname === '/api/v1/report') {
    try { return send(res, 200, await pushDiagnostics()); } catch (e) { return send(res, 500, { error: e.message }); }
  }
  return send(res, 404, { error: 'не найдено' });
}

ensureDir(config.stateDir);
const httpServer = http.createServer((req, res) => {
  server(req, res).catch((e) => send(res, 500, { error: e.message }));
});
httpServer.listen(port, '127.0.0.1', () => logger.info(`панель http://127.0.0.1:${port}`));
const timer = setInterval(() => { pushDiagnostics().then((r) => { if (r.error) logger.warn(r.error); }).catch((e) => logger.warn(e.message)); }, 1000);
timer.unref();
process.on('SIGINT', () => { clearInterval(timer); httpServer.close(() => process.exit(0)); });
process.on('SIGTERM', () => { clearInterval(timer); httpServer.close(() => process.exit(0)); });
