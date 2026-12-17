#!/usr/bin/env node
/* Приёмка Codex-коннектора: mock HiLow + fake `codex queue`, дедупликация,
   рестарт с курсора, Gate через proxy. Запуск: npm run acceptance. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startMockHilow } from './mock-hilow.mjs';
import { loadConfig } from '../../src/config.mjs';
import { Connector } from '../../src/connector.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const PROXY = path.join(ROOT, 'src', 'proxy.mjs');
const steps = [];
const check = (name, ok, extra = '') => {
  steps.push(Boolean(ok));
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  (' + extra + ')' : ''}`);
};
const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hilow-codex-accept-'));
const tokenFile = (dir) => { const f = path.join(dir, 'token.txt'); fs.writeFileSync(f, 'tok_anna\n'); return f; };
const fakeCodex = (dir) => {
  const file = path.join(dir, 'fake-codex.mjs');
  fs.writeFileSync(file, `import fs from 'node:fs';const log=process.env.FAKE_CODEX_LOG;const args=process.argv.slice(2);fs.appendFileSync(log, JSON.stringify(args)+'\\n');if(process.env.FAKE_CODEX_FAIL==='1')process.exit(1);\n`);
  return file;
};
const writeConfig = (dir, url, settingsPath, gate = 'read_only') => {
  const file = path.join(dir, 'config.json');
  const fake = path.join(dir, 'fake-codex.mjs');
  fs.writeFileSync(file, JSON.stringify({
    stateDir: './state',
    connections: [{
      connectionId: 'codex-main',
      mcpUrl: url,
      tokenRef: `file:${tokenFile(dir)}`,
      target: { type: 'session', id: 'thread-test' },
      adapter: { kind: 'codex', command: process.execPath, args: [fake], timeoutMs: 15000 },
      settingsPath,
      gate,
      enabled: true,
      poll: { timeoutSeconds: 1, limit: 100, minIntervalMs: 100, backoffMaxMs: 500 }
    }]
  }, null, 2));
  return file;
};
const quiet = { info: () => {}, warn: (...a) => console.error('WARN', ...a), error: (...a) => console.error('ERROR', ...a.slice(1)) };

class ProxyClient {
  constructor(configFile) {
    this.proc = spawn(process.execPath, [PROXY, '--config', configFile, '--connection', 'codex-main'], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.buffer = '';
    this.pending = new Map();
    this.nextId = 1;
    this.proc.stdout.on('data', (chunk) => {
      this.buffer += String(chunk);
      let index;
      while ((index = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, index).trim();
        this.buffer = this.buffer.slice(index + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        const waiter = this.pending.get(message.id);
        if (waiter) { this.pending.delete(message.id); waiter(message); }
      }
    });
  }
  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('timeout proxy')); }, 15000);
      this.pending.set(id, (message) => { clearTimeout(timer); resolve(message); });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  close() { try { this.proc.stdin.end(); } catch {} this.proc.kill(); }
}

const dir = tempDir();
const fake = fakeCodex(dir);
const logFile = path.join(dir, 'queue.log');
process.env.FAKE_CODEX_LOG = logFile;
const settingsPath = path.join(dir, 'settings.json');
const mock = await startMockHilow();
fs.writeFileSync(settingsPath, JSON.stringify({ gate: 'read_only', thread: 'auto', hilowUrl: mock.url }));
try {
  const configFile = writeConfig(dir, mock.url, settingsPath);
  let connector = new Connector({ config: loadConfig(configFile), logger: quiet });
  await connector.init();
  const runner = connector.runner('codex-main');
  mock.emit({ type: 'message.created', subject: { object: 'message', id: 'm1', chatId: 'c1', projectId: 'p1' }, data: { text: 'привет Codex' } });
  await runner.pollOnce();
  const first = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean) : [];
  check('событие доставлено через codex queue', first.length === 1 && first[0].includes('queue') && first[0].includes('thread-test') && first[0].includes('привет Codex'), JSON.stringify(first));
  check('после доставки очередь пуста', runner.state.queue.length === 0 && runner.state.delivered && Object.keys(runner.state.delivered).length === 1);
  const diagnostic = Object.values(runner.state.deliveries || {})[0];
  check('диагностика различает очередь Codex и сессию', diagnostic && diagnostic.stage === 'queued_codex' && diagnostic.thread === 'thread-test' && diagnostic.sessionAt === null && diagnostic.processedAt === null, JSON.stringify(diagnostic));
  await runner.pollOnce();
  const again = fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean);
  check('повторный опрос не дублирует', again.length === 1);

  const cursorBefore = runner.state.cursor;
  connector = new Connector({ config: loadConfig(configFile), logger: quiet });
  const restarted = connector.runner('codex-main');
  check('курсор сохранён после рестарта', restarted.state.cursor === cursorBefore, `${cursorBefore} -> ${restarted.state.cursor}`);
  mock.emit({ type: 'message.created', subject: { object: 'message', id: 'm2', chatId: 'c1', projectId: 'p1' }, data: { text: 'после рестарта' } });
  await restarted.pollOnce();
  const after = fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean);
  check('после рестарта доставка продолжается', after.length === 2 && after[1].includes('после рестарта'));

  const proxy = new ProxyClient(configFile);
  const denied = await proxy.request('tools/call', { name: 'send_message', arguments: { chatId: 'c1', text: 'нельзя' } });
  check('Gate read_only блокирует запись через proxy', Boolean(denied.error) || Boolean(denied.result?.isError), JSON.stringify(denied).slice(0, 200));
  fs.writeFileSync(settingsPath, JSON.stringify({ gate: 'full', thread: 'auto', hilowUrl: mock.url }));
  const allowed = await proxy.request('tools/call', { name: 'send_message', arguments: { chatId: 'c1', text: 'можно' } });
  check('Gate full разрешает запись через proxy', !allowed.error && !allowed.result?.isError, JSON.stringify(allowed).slice(0, 200));
  proxy.close();
} catch (error) {
  check('исключение приёмки', false, String(error.stack || error.message));
} finally {
  await mock.close().catch(() => {});
  const passed = steps.filter(Boolean).length;
  console.log(`Итог: ${passed}/${steps.length}`);
  process.exit(steps.every(Boolean) ? 0 : 1);
}
