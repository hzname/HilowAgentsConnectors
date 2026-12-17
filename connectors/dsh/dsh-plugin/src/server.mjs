/* Локальный HTTP API для страницы настроек плагина в DSH. Только 127.0.0.1. */

import http from 'node:http';
import { liveSessionIds, readSettings, settingsFile, writeSettings, currentSession } from './settings.mjs';

function json(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 32768) {
        reject(new Error('Тело запроса слишком велико'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Некорректный JSON'));
      }
    });
    req.on('error', reject);
  });
}

function state(ctx, config) {
  const sessions = liveSessionIds(ctx);
  const settings = readSettings(config);
  const current = currentSession();
  return {
    settings,
    sessions,
    currentSession: current,
    resolvedSessionId: settings.sessionId === 'auto'
      ? (current && (!sessions.length || sessions.includes(current)) ? current : (config.sessionId || sessions.at(-1) || ''))
      : settings.sessionId,
    settingsFile: settingsFile(config),
    metadata: { name: 'hilow-connector', version: '0.2.4' }
  };
}

export function startApiServer(ctx, config = {}) {
  const port = Number(config.apiPort) > 0 ? Number(config.apiPort) : 17890;
  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      json(res, 204, {});
      return;
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/api/hilow-connector/state' && req.method === 'GET') {
      json(res, 200, state(ctx, config));
      return;
    }
    if (url.pathname === '/api/hilow-connector/settings' && req.method === 'POST') {
      try {
        const body = await readBody(req);
        const hilowUrl = typeof body.hilowUrl === 'string' ? body.hilowUrl.trim() : '';
        if (!hilowUrl || !/^https?:\/\/\S+$/.test(hilowUrl)) {
          throw new Error('Адрес HiLow должен быть http(s) URL без пробелов');
        }
        const next = writeSettings(config, { sessionId: body.sessionId, gate: body.gate, hilowUrl, importantOnly: body.importantOnly });
        json(res, 200, state(ctx, { ...config, initialSettings: next }));
      } catch (error) {
        json(res, 400, { error: String(error?.message || error) });
      }
      return;
    }
    json(res, 404, { error: 'Не найдено' });
  });
  server.on('error', (error) => {
    if (ctx?.logger?.warn) ctx.logger.warn(`[hilow-connector] API ${port}: ${String(error)}`);
  });
  server.listen(port, '127.0.0.1');
  return {
    port,
    close: () => new Promise((resolve) => {
      try { server.close(() => resolve()); } catch { resolve(); }
    })
  };
}
