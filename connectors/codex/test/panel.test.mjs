import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('panel: claim сохраняет connectionId и шлёт received/appeared с deviceToken', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hilow-panel-'));
  const received = [];
  let claimBody = null;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (req.url === '/api/connector-devices/claim') {
        claimBody = JSON.parse(body);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ deviceId: 'cd_1', deviceToken: 'devtok', connectionId: 'cc_1' }));
      }
      if (req.url === '/api/connector-devices/diagnostics') {
        const parsed = JSON.parse(body);
        received.push({ auth: req.headers.authorization, marks: parsed.marks });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ accepted: parsed.marks.length, rejected: [] }));
      }
      res.writeHead(404); res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const configFile = path.join(dir, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({
    stateDir: './state',
    connections: [{
      connectionId: 'cc_1', mcpUrl: base + '/mcp', tokenRef: 'env:TEST_TOKEN',
      target: { type: 'session', id: 'thread-1' },
      adapter: { kind: 'codex-app-server', command: 'codex' }, gate: 'read_only'
    }, {
      connectionId: 'cc_2', mcpUrl: base + '/mcp', tokenRef: 'env:TEST_TOKEN',
      target: { type: 'session', id: 'thread-2' },
      adapter: { kind: 'codex-app-server', command: 'codex' }, gate: 'read_only'
    }]
  }));
  fs.mkdirSync(path.join(dir, 'state', 'cc_1'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'state', 'cc_1', 'state.json'), JSON.stringify({
    cursor: 5,
    queue: [],
    deliveries: {
      ev_1: { eventId: 'ev_1', seq: 1, type: 'message.created', target: { type: 'session', id: 'thread-1' }, thread: 'thread-1', receivedAt: '2026-12-18T00:00:00.000Z', queuedAt: '2026-12-18T00:00:01.000Z', stage: 'appeared', turnId: 'turn-1' }
    }
  }));
  fs.mkdirSync(path.join(dir, 'state', 'cc_2'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'state', 'cc_2', 'state.json'), JSON.stringify({
    cursor: 6, queue: [],
    deliveries: {
      ev_2: { eventId: 'ev_2', seq: 2, type: 'message.created', target: { type: 'session', id: 'thread-2' }, thread: 'thread-2', receivedAt: '2026-12-18T00:00:02.000Z', queuedAt: '2026-12-18T00:00:03.000Z', stage: 'appeared', turnId: 'turn-2' }
    }
  }));
  const port = 55001;
  const panel = spawn(process.execPath, [fileURLToPath(new URL('../src/panel.mjs', import.meta.url)), '--config', configFile, '--port', String(port)], {
    env: { ...process.env, TEST_TOKEN: 'test-token', HILOW_CODEX_PANEL_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe']
  });
  try {
    for (let i = 0; i < 30; i++) { await sleep(200); try { if ((await fetch(`http://127.0.0.1:${port}/api/v1/status`)).ok) break; } catch {} }
    const pair = await fetch(`http://127.0.0.1:${port}/api/v1/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hilowUrl: base, code: 'ABCD-EFGH' }) });
    const paired = await pair.json();
    assert.equal(pair.status, 201);
    assert.equal(paired.connectionId, 'cc_1');
    assert.equal(claimBody.device.id.length > 0, true);
    await sleep(200);
    const report = await (await fetch(`http://127.0.0.1:${port}/api/v1/report`, { method: 'POST' })).json();
    assert.equal(report.sent, 2);
    assert.equal(received.length >= 1, true);
    const all = received.flatMap((item) => item.marks);
    assert.equal(all.some((m) => m.eventId === 'ev_2'), false, 'отметки непривязанного второго подключения не уходят под первым');
    assert.equal(all.some((m) => m.connectionId === 'cc_1' && m.stage === 'received' && m.eventId === 'ev_1'), true);
    assert.equal(all.some((m) => m.stage === 'appeared' && m.evidence.kind === 'app_server' && m.targetThreadId === 'thread-1'), true);
    assert.equal(all.some((m) => m.stage === 'processed'), false, 'processed не отправляется без явного ack');
    assert.equal(received[0].auth, 'Bearer devtok');
    const status = await (await fetch(`http://127.0.0.1:${port}/api/v1/status`)).json();
    assert.equal(status.device.connectionId, 'cc_1');
    assert.equal(status.device.deviceToken, undefined);
    const created = await fetch(`http://127.0.0.1:${port}/api/v1/connections`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ connectionId: 'cc_3', name: 'Третий', mcpUrl: base + '/mcp', tokenRef: 'env:TEST_TOKEN', target: { type: 'session', id: 'thread-3' }, gate: 'read_only' })
    });
    assert.equal(created.status, 201);
    const paused = await fetch(`http://127.0.0.1:${port}/api/v1/connections/cc_3/enable`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(paused.status, 200);
    const retarget = await fetch(`http://127.0.0.1:${port}/api/v1/connections/cc_3/target`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ threadId: 'thread-4' }) });
    assert.equal(retarget.status, 200);
  } finally {
    panel.kill();
    await new Promise((resolve) => server.close(resolve));
  }
});
