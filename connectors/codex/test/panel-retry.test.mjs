import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function harness({ failFirst = false, count = 1, port }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hilow-panel-retry-'));
  const batches = [];
  let fail = failFirst;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (req.url === '/api/connector-devices/claim') {
        res.writeHead(201, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ deviceId: 'cd_1', deviceToken: 'devtok', connectionId: 'cc_1' }));
      }
      if (req.url === '/api/connector-devices/diagnostics') {
        const parsed = JSON.parse(body);
        if (fail) { fail = false; res.writeHead(502, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'bad gateway' })); }
        batches.push(parsed.marks);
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
    connections: [{ connectionId: 'cc_1', mcpUrl: base + '/mcp', tokenRef: 'env:TEST_TOKEN', target: { type: 'session', id: 'thread-1' }, adapter: { kind: 'codex-app-server', command: 'codex' }, gate: 'read_only' }]
  }));
  fs.mkdirSync(path.join(dir, 'state', 'cc_1'), { recursive: true });
  const deliveries = {};
  for (let i = 0; i < count; i += 1) {
    deliveries['ev_' + i] = { eventId: 'ev_' + i, seq: i + 1, type: 'message.created', target: { type: 'session', id: 'thread-1' }, thread: 'thread-1', receivedAt: '2026-12-18T00:00:00.000Z', queuedAt: null, stage: 'received', attempt: 1 };
  }
  fs.writeFileSync(path.join(dir, 'state', 'cc_1', 'state.json'), JSON.stringify({ cursor: count, queue: [], deliveries }));
  const panel = spawn(process.execPath, [fileURLToPath(new URL('../src/panel.mjs', import.meta.url)), '--config', configFile, '--port', String(port)], {
    env: { ...process.env, TEST_TOKEN: 'test-token' }, stdio: ['ignore', 'pipe', 'pipe']
  });
  for (let i = 0; i < 30; i++) { await sleep(200); try { if ((await fetch(`http://127.0.0.1:${port}/api/v1/status`)).ok) break; } catch {} }
  const pair = await fetch(`http://127.0.0.1:${port}/api/v1/pair`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hilowUrl: base, code: 'ABCD-EFGH' }) });
  assert.equal(pair.status, 201);
  const report = () => fetch(`http://127.0.0.1:${port}/api/v1/report`, { method: 'POST' }).then((r) => r.json());
  return { report, batches, close: async () => { panel.kill(); await new Promise((resolve) => server.close(resolve)); } };
}

test('panel: 502 не теряет отметку, повторный report доставляет', async () => {
  const h = await harness({ failFirst: true, count: 1, port: 55003 });
  try {
    const first = await h.report();
    assert.equal(first.sent, 0);
    const second = await h.report();
    assert.equal(second.sent, 1);
    assert.equal(h.batches.length, 1);
    assert.equal(h.batches[0][0].eventId, 'ev_0');
  } finally { await h.close(); }
});

test('panel: 101 отметка отправляется батчами 100+1 без потери хвоста', async () => {
  const h = await harness({ count: 101, port: 55004 });
  try {
    const result = await h.report();
    assert.equal(result.sent, 101);
    assert.deepEqual(h.batches.map((batch) => batch.length), [100, 1]);
    assert.equal(h.batches[1][0].eventId, 'ev_100');
  } finally { await h.close(); }
});
