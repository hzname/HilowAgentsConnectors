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
const config = loadConfig(configPath);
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
function device() {
  return readJson(deviceFile, null);
}
function originOf(url) {
  try { return new URL(url).origin; } catch { return ''; }
}
function stateOf(connection) {
  return readJson(path.join(connection.stateDir, 'state.json'), {}) || {};
}

async function pair(body) {
  const code = String(body.code || '').trim();
  if (!code) throw Object.assign(new Error('нужен код привязки'), { status: 400 });
  const hilowUrl = String(body.hilowUrl || config.connections[0]?.mcpUrl || '').replace(/\/+$/, '');
  const origin = originOf(hilowUrl);
  if (!/^https?:\/\//.test(origin)) throw Object.assign(new Error('нужен адрес HiLow'), { status: 400 });
  const existing = device();
  const nativeId = existing?.id || crypto.randomUUID();
  const response = await fetch(origin + '/api/connector-devices/claim', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, device: { id: nativeId, name: os.hostname(), os: `${process.platform} ${os.release()}`, connectorVersion: '0.1.0' } })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(result.error || `claim HTTP ${response.status}`), { status: response.status });
  if (!result.deviceToken || !result.connectionId) throw Object.assign(new Error('claim не вернул deviceToken/connectionId'), { status: 502 });
  writeJsonAtomic(deviceFile, { id: nativeId, deviceId: result.deviceId, deviceToken: result.deviceToken, connectionId: result.connectionId, hilowUrl: origin, pairedAt: nowIso() });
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
  const dev = device();
  if (!dev?.deviceToken || !dev?.connectionId) return { sent: 0 };
  const sent = readJson(sentFile, {}) || {};
  const marks = [];
  for (const connection of config.connections) {
    const state = stateOf(connection);
    for (const entry of Object.values(state.deliveries || {})) {
      if (!entry?.eventId || entry.stage === 'queued_codex' || entry.stage === 'queued') continue;
      for (const mark of marksFor(connection, entry, dev)) {
        const key = `${mark.eventId}|${mark.stage}|${mark.attempt}`;
        if (!sent[key]) { marks.push(mark); sent[key] = { pending: true }; }
      }
    }
    if (marks.length >= 100) break;
  }
  if (!marks.length) return { sent: 0 };
  const response = await fetch(dev.hilowUrl + '/api/connector-devices/diagnostics', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + dev.deviceToken },
    body: JSON.stringify({ marks: marks.slice(0, 100) })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) return { sent: 0, error: result.error || `HTTP ${response.status}` };
  const rejected = new Set((result.rejected || []).map((item) => item.index));
  marks.slice(0, 100).forEach((mark, index) => {
    const key = `${mark.eventId}|${mark.stage}|${mark.attempt}`;
    if (rejected.has(index)) delete sent[key];
    else sent[key] = { at: mark.at, acceptedAt: nowIso() };
  });
  writeJsonAtomic(sentFile, sent);
  return { sent: result.accepted || 0, rejected: result.rejected || [] };
}

async function server(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const method = req.method || 'GET';
  if (method === 'OPTIONS') return send(res, 204, {});
  if (method === 'GET' && url.pathname === '/api/v1/status') {
    const dev = device();
    return send(res, 200, {
      ok: true,
      device: dev ? { deviceId: dev.deviceId, connectionId: dev.connectionId, hilowUrl: dev.hilowUrl } : null,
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
