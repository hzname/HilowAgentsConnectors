import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { applyCodexSettings, readCodexSettings } from '../src/settings.mjs';
import { CodexQueueAdapter, CodexAppServerAdapter, formatCodexEvent } from '../src/connector.mjs';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hilow-codex-'));
}

test('settings: gate, thread, hilowUrl и приоритет над config', () => {
  const dir = tempDir();
  const settings = path.join(dir, 'settings.json');
  fs.writeFileSync(settings, JSON.stringify({ gate: 'full', thread: 'thread-42', hilowUrl: 'https://new.example/mcp' }));
  const config = path.join(dir, 'config.json');
  fs.writeFileSync(path.join(dir, 'token.txt'), 'tok');
  fs.writeFileSync(config, JSON.stringify({
    stateDir: './state',
    connections: [{
      connectionId: 'codex-main',
      mcpUrl: 'https://old.example/mcp',
      tokenRef: 'file:./token.txt',
      target: { type: 'session', id: 'auto' },
      adapter: { kind: 'codex', command: 'codex-test', args: ['--fake'] },
      settingsPath: './settings.json',
      gate: 'read_only'
    }]
  }));
  const loaded = loadConfig(config);
  assert.equal(loaded.connections[0].mcpUrl, 'https://new.example/mcp');
  assert.equal(loaded.connections[0].adapter.kind, 'codex');
  assert.equal(loaded.connections[0].adapter.command, 'codex-test');
  assert.deepEqual(loaded.connections[0].adapter.argsPrefix, ['--fake']);
  assert.equal(loaded.connections[0].adapter.resume, true);
  const parsed = readCodexSettings(settings);
  assert.equal(parsed.thread, 'thread-42');
  assert.equal(parsed.gate, 'full');
  applyCodexSettings(loaded.connections[0], parsed);
  assert.equal(loaded.connections[0].gate, 'full');
  assert.equal(loaded.connections[0].target.id, 'thread-42');
});

test('formatCodexEvent и выбор thread', () => {
  const text = formatCodexEvent({ seq: 7, type: 'message.created', subject: { object: 'message', id: 'm1', code: 'HQA-1' }, actor: { name: 'Анна' }, data: { text: 'привет' } });
  assert.match(text, /#7 message\.created HQA-1 — Анна/);
  assert.match(text, /привет/);
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'session_index.jsonl'), JSON.stringify({ id: 'thread-1' }) + '\n' + JSON.stringify({ id: 'thread-2' }) + '\n');
  const adapter = new CodexQueueAdapter({ home: dir });
  assert.equal(adapter.resolveThread({ id: 'explicit-thread' }), 'explicit-thread');
  assert.equal(adapter.resolveThread({ id: 'auto' }), 'thread-2');
});

test('direct: turn/steer в App Server, владеющий активным ходом', async () => {
  const dir = tempDir();
  const fake = path.join(dir, 'fake-app-server.mjs');
  fs.writeFileSync(fake, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
let seen = null;
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }) + '\\n');
  if (m.method === 'thread/read') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { thread: { id: m.params.threadId, status: { type: 'active' }, turns: [{ id: 'turn-1', status: 'inProgress', clientUserMessageId: seen }] } } }) + '\\n');
  if (m.method === 'turn/steer') { seen = m.params.clientUserMessageId; process.stderr.write('STEER ' + m.params.expectedTurnId + '\\n'); process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { turnId: 'turn-1' } }) + '\\n'); }
});
`);
  const adapter = new CodexAppServerAdapter({ command: process.execPath, argsPrefix: [fake], timeoutMs: 5000 });
  const result = await adapter.deliver({ target: { id: 'thread-1' }, event: { eventId: 'ev-test-1', seq: 1, type: 'message.created', subject: { id: 'm1' }, actor: { name: 'Анна' }, data: { text: 'привет' } } });
  assert.equal(result.turnId, 'turn-1');
  assert.equal(result.route, 'direct');
  assert.equal(result.appeared, true);
  adapter.proc?.kill();
});

test('direct: без активного хода — unavailable, не queue', async () => {
  const dir = tempDir();
  const fake = path.join(dir, 'fake-idle.mjs');
  fs.writeFileSync(fake, `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }) + '\\n');
  if (m.method === 'thread/read') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { thread: { id: m.params.threadId, status: { type: 'idle' }, turns: [] } } }) + '\\n');
});
`);
  const adapter = new CodexAppServerAdapter({ command: process.execPath, argsPrefix: [fake], timeoutMs: 5000 });
  await assert.rejects(() => adapter.deliver({ target: { id: 'thread-1' }, event: { seq: 1, type: 'message.created', subject: { id: 'm1' } } }), (e) => e.code === 'direct_route_unavailable');
  adapter.proc?.kill();
});
