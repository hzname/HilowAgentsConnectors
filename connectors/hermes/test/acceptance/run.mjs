#!/usr/bin/env node
/* Приёмочный прогон коннектора по разделу 7 контракта.
   По умолчанию поднимает тестовый HiLow (test/acceptance/mock-hilow.mjs) на свободном порту,
   поэтому не требует ни сети, ни базы, ни секретов. Каждый сценарий печатает шаги и итог;
   при падении видно сценарий и шаг.
   Запуск: npm run acceptance            все сценарии
           npm run acceptance -- --only S7   один сценарий
   Лицензия HilowAgentsConnectors License 1.0 (LicenseRef-HAC-1.0). */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startMockHilow } from './mock-hilow.mjs';
import { loadConfig } from '../../src/config.mjs';
import { Connector } from '../../src/connector.mjs';
import { GateStore } from '../../src/gate-store.mjs';
import { sendJournalEntry } from '../../src/gate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const PROXY = path.join(ROOT, 'src', 'proxy.mjs');
const CLI = path.join(ROOT, 'src', 'cli.mjs');

/* ---------- общие помощники ---------- */

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hilow-acceptance-'));
}

function writeToken(dir, name, token) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, token + '\n', { mode: 0o600 });
  return name;
}

/** Конфигурация коннектора: токены лежат отдельными файлами, в JSON их нет. */
function writeConfig(dir, connections) {
  const file = path.join(dir, 'config.json');
  const body = {
    stateDir: './state',
    connections: connections.map((item) => ({
      connectionId: item.id,
      mcpUrl: item.url,
      tokenRef: `file:${item.tokenFile}`,
      target: item.target || { type: 'session', id: `hermes-${item.id}` },
      adapter: item.adapter || { kind: 'spool', dir: `./inbox/${item.id}` },
      gate: item.gate || 'read_only',
      enabled: item.enabled !== false,
      poll: { timeoutSeconds: 1, limit: 100, minIntervalMs: 200, backoffMaxMs: 1000 },
      ...(item.autoWindowMinutes ? { autoWindowMinutes: item.autoWindowMinutes } : {})
    }))
  };
  fs.writeFileSync(file, JSON.stringify(body, null, 2));
  return file;
}

const quietLogger = {
  info: () => {},
  warn: (...args) => console.error('    WARN', ...args),
  error: (...args) => console.error('    ERROR', ...args.slice(1))
};

function openConnector(configFile, { adapterFactory } = {}) {
  return new Connector({ config: loadConfig(configFile), adapterFactory, logger: quietLogger });
}

async function baseline(connector) {
  await connector.init();
}

function inboxFiles(configDir, connectionId) {
  const dir = path.join(configDir, 'inbox', connectionId);
  try {
    return fs.readdirSync(dir).filter((name) => name.endsWith('.json')).sort();
  } catch {
    return [];
  }
}

function readEnvelopes(configDir, connectionId) {
  return inboxFiles(configDir, connectionId).map((name) => JSON.parse(fs.readFileSync(path.join(configDir, 'inbox', connectionId, name), 'utf8')));
}

function toolPayload(result) {
  const part = (result?.content || []).find((item) => item.type === 'text');
  let data = null;
  try { data = JSON.parse(part?.text || ''); } catch { data = part?.text || null; }
  return { data, isError: Boolean(result?.isError) };
}

class ProxyClient {
  constructor(configFile, connectionId) {
    this.proc = spawn(process.execPath, [PROXY, '--config', configFile, '--connection', connectionId], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.buffer = '';
    this.pending = new Map();
    this.nextId = 1;
    this.stderr = '';
    this.proc.stdout.on('data', (chunk) => this.onData(String(chunk)));
    this.proc.stderr.on('data', (chunk) => { this.stderr += String(chunk); });
  }

  onData(text) {
    this.buffer += text;
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      const waiter = this.pending.get(message.id);
      if (waiter) {
        this.pending.delete(message.id);
        waiter(message);
      }
    }
  }

  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`таймаут прокси на ${method}; stderr: ${this.stderr.slice(-500)}`));
      }, 15000);
      this.pending.set(id, (message) => { clearTimeout(timer); resolve(message); });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async call(tool, args) {
    const response = await this.request('tools/call', { name: tool, arguments: args });
    if (response.error) throw new Error(`JSON-RPC ошибка: ${response.error.message}`);
    return response.result;
  }

  close() {
    try { this.proc.stdin.end(); } catch { /* уже закрыт */ }
    this.proc.kill();
  }
}

function runCli(args) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [CLI, ...args], { cwd: ROOT }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${error.message}; ${stderr || stdout}`));
      else resolve(stdout);
    });
  });
}

function startReceiver({ failFirst = 0 } = {}) {
  const received = [];
  let attempts = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      attempts += 1;
      if (attempts <= failFirst) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end('{"error":"получатель занят"}');
        return;
      }
      received.push(JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      url: `http://127.0.0.1:${server.address().port}/events`,
      received,
      attempts: () => attempts,
      close: () => new Promise((done) => server.close(done))
    }));
  });
}

/* ---------- сценарии ---------- */

const scenarios = [];
function scenario(id, title, fn) {
  scenarios.push({ id, title, fn });
}

class Checks {
  constructor(dir) {
    this.dir = dir;
    this.cleanups = [];
    this.stepNo = 0;
  }

  step(text) {
    this.stepNo += 1;
    console.log(`    ${this.stepNo}. ${text}`);
  }

  onCleanup(fn) {
    this.cleanups.push(fn);
  }

  eq(actual, expected, message) {
    assert.deepEqual(actual, expected, message);
  }

  ok(value, message) {
    assert.ok(value, message);
  }

  async cleanup() {
    for (const fn of this.cleanups.reverse()) {
      try { await fn(); } catch { /* уборка не должна скрывать результат */ }
    }
  }
}

scenario('S1', 'Два сервера выдали одинаковый идентификатор события', async (t) => {
  const a = await startMockHilow();
  const b = await startMockHilow();
  t.onCleanup(() => a.close());
  t.onCleanup(() => b.close());
  t.step('подняты два независимых HiLow');
  const configFile = writeConfig(t.dir, [
    { id: 'srv-a', url: a.url, tokenFile: writeToken(t.dir, 'token-a.txt', 'tok_anna'), gate: 'full' },
    { id: 'srv-b', url: b.url, tokenFile: writeToken(t.dir, 'token-b.txt', 'tok_boris'), gate: 'full' }
  ]);
  const connector = openConnector(configFile);
  await baseline(connector);
  t.step('оба подключения получили стартовый курсор; журналы получили событие ev_same_1');
  a.emit({ eventId: 'ev_same_1', type: 'message.created', subject: { object: 'message', id: 'm_a', chatId: 'c1', projectId: 'p1' }, data: { text: 'сервер A' } });
  b.emit({ eventId: 'ev_same_1', type: 'message.created', subject: { object: 'message', id: 'm_b', chatId: 'c2', projectId: 'p2' }, data: { text: 'сервер B' } });
  await connector.runner('srv-a').pollOnce();
  await connector.runner('srv-b').pollOnce();
  const envelopesA = readEnvelopes(t.dir, 'srv-a');
  const envelopesB = readEnvelopes(t.dir, 'srv-b');
  t.eq(envelopesA.length, 1, 'получатель A получил своё событие');
  t.eq(envelopesB.length, 1, 'получатель B получил своё событие');
  t.eq(envelopesA[0].event.eventId, 'ev_same_1');
  t.eq(envelopesB[0].event.eventId, 'ev_same_1');
  t.eq(envelopesA[0].connectionId, 'srv-a');
  t.eq(envelopesB[0].connectionId, 'srv-b');
  t.step('одинаковый eventId не смешал очереди подключений');
  await connector.call('srv-a', 'send_message', { chatId: 'c1', text: 'ответ через A' });
  await connector.call('srv-b', 'send_message', { chatId: 'c2', text: 'ответ через B' });
  t.ok(a.calls.some((call) => call.tool === 'send_message' && call.args.text === 'ответ через A'), 'ответ A ушёл на сервер A');
  t.ok(!a.calls.some((call) => call.tool === 'send_message' && call.args.text === 'ответ через B'), 'ответ B не ушёл на сервер A');
  t.ok(b.calls.some((call) => call.tool === 'send_message' && call.args.text === 'ответ через B'), 'ответ B ушёл на сервер B');
});

scenario('S2', 'Один сервер, два токена с разными Gate', async (t) => {
  const mock = await startMockHilow();
  t.onCleanup(() => mock.close());
  const configFile = writeConfig(t.dir, [
    { id: 'ro', url: mock.url, tokenFile: writeToken(t.dir, 'token-ro.txt', 'tok_anna'), gate: 'read_only' },
    { id: 'full', url: mock.url, tokenFile: writeToken(t.dir, 'token-full.txt', 'tok_boris'), gate: 'full' }
  ]);
  const connector = openConnector(configFile);
  await baseline(connector);
  mock.emit({ type: 'message.created', subject: { object: 'message', id: 'm_c1', chatId: 'c1', projectId: 'p1' }, data: { text: 'только для Анны' } });
  mock.emit({ type: 'message.created', subject: { object: 'message', id: 'm_c2', chatId: 'c2', projectId: 'p2' }, data: { text: 'для обоих' } });
  t.step('в журнале два события: чат c1 видит только Анна, чат c2 — Анна и Борис');
  await connector.runner('ro').pollOnce();
  await connector.runner('full').pollOnce();
  t.eq(readEnvelopes(t.dir, 'ro').map((item) => item.event.subject.id), ['m_c1', 'm_c2'], 'подключение read_only видит оба чата');
  t.eq(readEnvelopes(t.dir, 'full').map((item) => item.event.subject.id), ['m_c2'], 'подключение full видит только свой чат');
  t.step('видимость проверена сервером независимо для каждого токена');
  let denied = null;
  try {
    await connector.call('ro', 'send_message', { chatId: 'c1', text: 'ответ' });
  } catch (error) {
    denied = error;
  }
  t.ok(denied && denied.code === 'gate_denied', 'read_only остановил запись до вызова HiLow');
  t.ok(!mock.calls.some((call) => call.tool === 'send_message'), 'сервер не получил запрещённый вызов');
  await connector.call('full', 'send_message', { chatId: 'c2', text: 'ответ' });
  t.ok(mock.calls.some((call) => call.tool === 'send_message' && call.user === 'u2'), 'full отправил ответ');
});

scenario('S3', 'Получатель выключен, затем коннектор перезапущен', async (t) => {
  const mock = await startMockHilow();
  t.onCleanup(() => mock.close());
  const configFile = writeConfig(t.dir, [
    { id: 'pending', url: mock.url, tokenFile: writeToken(t.dir, 'token-p.txt', 'tok_anna'), gate: 'read_only', adapter: { kind: 'http', url: 'http://127.0.0.1:1/events', timeoutMs: 1500 } },
    { id: 'alive', url: mock.url, tokenFile: writeToken(t.dir, 'token-a.txt', 'tok_boris'), gate: 'read_only' }
  ]);
  const connector = openConnector(configFile);
  await baseline(connector);
  mock.emit({ type: 'message.created', subject: { object: 'message', id: 'm1', chatId: 'c1', projectId: 'p1' }, data: { text: 'первое' } });
  mock.emit({ type: 'message.created', subject: { object: 'message', id: 'm2', chatId: 'c2', projectId: 'p2' }, data: { text: 'второе' } });
  await connector.runner('pending').pollOnce();
  await connector.runner('alive').pollOnce();
  t.eq(connector.runner('pending').state.queue.length, 2, 'очередь недоступного получателя сохранила оба события');
  t.eq(readEnvelopes(t.dir, 'alive').length, 1, 'второе подключение продолжало работать');
  t.step('получатель включён, коннектор перезапущен');
  const receiver = await startReceiver();
  t.onCleanup(() => receiver.close());
  const restarted = openConnector(writeConfig(t.dir, [
    { id: 'pending', url: mock.url, tokenFile: 'token-p.txt', gate: 'read_only', adapter: { kind: 'http', url: receiver.url, timeoutMs: 3000 } },
    { id: 'alive', url: mock.url, tokenFile: 'token-a.txt', gate: 'read_only' }
  ]));
  await restarted.runner('pending').pollOnce();
  t.eq(receiver.received.map((item) => item.event.subject.id), ['m1', 'm2'], 'очередь доставлена после перезапуска в исходном порядке');
  t.eq(restarted.runner('pending').state.queue.length, 0, 'очередь пуста после подтверждения');
  t.eq(readEnvelopes(t.dir, 'alive').length, 1, 'соседнее подключение не получило дублей');
});

scenario('S4', 'Сбой после сохранения пакета до передачи', async (t) => {
  const mock = await startMockHilow();
  t.onCleanup(() => mock.close());
  const receiver = await startReceiver({ failFirst: 1 });
  t.onCleanup(() => receiver.close());
  const config = (url) => writeConfig(t.dir, [
    { id: 'work', url: mock.url, tokenFile: writeToken(t.dir, 'token-w.txt', 'tok_anna'), gate: 'read_only', adapter: { kind: 'http', url, timeoutMs: 3000 } }
  ]);
  const configFile = config(receiver.url);
  const connector = openConnector(configFile);
  await baseline(connector);
  mock.emit({ type: 'message.created', subject: { object: 'message', id: 'm1', chatId: 'c1', projectId: 'p1' }, data: { text: 'первое' } });
  mock.emit({ type: 'message.created', subject: { object: 'message', id: 'm2', chatId: 'c2', projectId: 'p2' }, data: { text: 'второе' } });
  await connector.runner('work').pollOnce();
  const runner = connector.runner('work');
  t.eq(runner.state.queue.length, 2, 'пакет сохранён в очередь после отказа получателя');
  t.eq(runner.state.cursor, 2, 'курсор сохранён вместе с пакетом');
  t.step('коннектор перезапущен, получатель принимает');
  const restarted = openConnector(configFile);
  await restarted.runner('work').deliverAll();
  t.eq(receiver.received.map((item) => item.event.subject.id), ['m1', 'm2'], 'пакет доставлен из очереди в исходном порядке');
  t.eq(restarted.runner('work').state.queue.length, 0, 'после подтверждения очередь очищена');
});

scenario('S5', 'В режиме self человек и агент пишут от одного имени', async (t) => {
  const mock = await startMockHilow();
  t.onCleanup(() => mock.close());
  const configFile = writeConfig(t.dir, [
    { id: 'work', url: mock.url, tokenFile: writeToken(t.dir, 'token-s.txt', 'tok_self'), gate: 'read_only' }
  ]);
  const stateDir = path.join(t.dir, 'state', 'work');
  const gate = new GateStore(stateDir);
  gate.recordSend(sendJournalEntry({ tool: 'send_message', args: { chatId: 'c1', text: 'наш ответ' }, actorId: 'u5' }));
  t.step('в журнале отправок есть наш ответ «наш ответ»');
  const connector = openConnector(configFile);
  await baseline(connector);
  mock.emit({ type: 'message.created', subject: { object: 'message', id: 'm_own', chatId: 'c1', projectId: 'p1' }, data: { text: 'наш ответ' }, actor: { id: 'u5', name: 'Общее имя' } });
  mock.emit({ type: 'message.created', subject: { object: 'message', id: 'm_human', chatId: 'c1', projectId: 'p1' }, data: { text: 'чужое сообщение' }, actor: { id: 'u5', name: 'Общее имя' } });
  await connector.runner('work').pollOnce();
  const events = readEnvelopes(t.dir, 'work').map((item) => item.event);
  const own = events.find((event) => event.subject.id === 'm_own');
  const human = events.find((event) => event.subject.id === 'm_human');
  t.eq(own.isOwnAction, true, 'совпавшее с журналом отправок помечено собственным');
  t.ok(!human.isOwnAction, 'сообщение человека от того же имени не помечено');
});

scenario('S6', 'В read_only агент пытается отправить ответ', async (t) => {
  const mock = await startMockHilow();
  t.onCleanup(() => mock.close());
  const configFile = writeConfig(t.dir, [
    { id: 'work', url: mock.url, tokenFile: writeToken(t.dir, 'token-r.txt', 'tok_anna'), gate: 'read_only' }
  ]);
  const pump = openConnector(configFile);
  await baseline(pump);
  mock.emit({ type: 'message.created', subject: { object: 'message', id: 'm1', chatId: 'c1', projectId: 'p1' }, data: { text: 'ответь мне' } });
  await pump.runner('work').pollOnce();
  t.eq(readEnvelopes(t.dir, 'work').length, 1, 'входящее событие доставлено получателю');
  const proxy = new ProxyClient(configFile, 'work');
  t.onCleanup(() => proxy.close());
  const result = await proxy.call('send_message', { chatId: 'c1', text: 'ответ агента' });
  const payload = toolPayload(result);
  t.eq(payload.isError, true, 'запись остановлена');
  t.eq(payload.data.code, 'gate_denied', 'причина — запрет Gate');
  t.ok(!mock.calls.some((call) => call.tool === 'send_message'), 'HiLow не получил вызов записи');
});

scenario('S7', 'В auto агент запрашивает действие за пределами поручения', async (t) => {
  const mock = await startMockHilow();
  t.onCleanup(() => mock.close());
  const configFile = writeConfig(t.dir, [
    { id: 'work', url: mock.url, tokenFile: writeToken(t.dir, 'token-au.txt', 'tok_anna'), gate: 'auto' }
  ]);
  const pump = openConnector(configFile);
  await baseline(pump);
  mock.emit({ type: 'message.created', subject: { object: 'message', id: 'm1', chatId: 'c1', projectId: 'p1' }, data: { text: 'ответь в этом чате' }, actor: { id: 'u1', name: 'Анна' } });
  await pump.runner('work').pollOnce();
  const proxy = new ProxyClient(configFile, 'work');
  t.onCleanup(() => proxy.close());
  const allowed = await proxy.call('send_message', { chatId: 'c1', text: 'ответ в чат поручения' });
  t.ok(!toolPayload(allowed).isError, 'в границах поручения запись разрешена');
  const asked = await proxy.call('send_message', { chatId: 'c2', text: 'ответ в чужой чат' });
  const payload = toolPayload(asked);
  t.eq(payload.isError, true, 'за пределами поручения запись заблокирована');
  t.eq(payload.data.code, 'gate_ask', 'запрошено подтверждение');
  const approvalId = payload.data.approvalId;
  t.ok(approvalId, 'получен id подтверждения');
  t.ok(!mock.calls.some((call) => call.tool === 'send_message' && call.args.chatId === 'c2'), 'до подтверждения HiLow вызова не было');
  await runCli(['approve', approvalId, '--config', configFile]);
  const after = await proxy.call('send_message', { chatId: 'c2', text: 'ответ в чужой чат' });
  t.ok(!toolPayload(after).isError, 'после подтверждения запись разрешена');
});

scenario('S8', 'В full токен не имеет права изменения', async (t) => {
  const mock = await startMockHilow();
  t.onCleanup(() => mock.close());
  const configFile = writeConfig(t.dir, [
    { id: 'work', url: mock.url, tokenFile: writeToken(t.dir, 'token-nr.txt', 'tok_reader'), gate: 'full' }
  ]);
  const connector = openConnector(configFile);
  await baseline(connector);
  const proxy = new ProxyClient(configFile, 'work');
  t.onCleanup(() => proxy.close());
  const result = await proxy.call('update_task', { taskId: 't1', title: 'новая' });
  const payload = toolPayload(result);
  t.eq(payload.isError, true, 'запись отклонена');
  t.ok(/Недостаточно прав/.test(String(payload.data.error?.message || payload.data.error)), 'отказ HiLow передан получателю');
  t.ok(mock.calls.some((call) => call.tool === 'update_task'), 'вызов дошёл до сервера и отклонён правами токена');
});

scenario('S9', 'До повтора записи Gate переключён с full на read_only', async (t) => {
  const mock = await startMockHilow();
  t.onCleanup(() => mock.close());
  const tokenFile = writeToken(t.dir, 'token-g.txt', 'tok_anna');
  const configFile = writeConfig(t.dir, [
    { id: 'work', url: mock.url, tokenFile, gate: 'full' }
  ]);
  const proxy = new ProxyClient(configFile, 'work');
  t.onCleanup(() => proxy.close());
  const first = await proxy.call('send_message', { chatId: 'c1', text: 'первая запись' });
  t.ok(!toolPayload(first).isError, 'в full запись прошла');
  t.step('пользователь переключил Gate на read_only в конфигурации, прокси не перезапускался');
  const pid = proxy.proc.pid;
  const body = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  body.connections[0].gate = 'read_only';
  fs.writeFileSync(configFile, JSON.stringify(body, null, 2));
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(configFile, future, future);
  await new Promise((resolve) => setTimeout(resolve, 150));
  const second = await proxy.call('send_message', { chatId: 'c1', text: 'повтор записи' });
  const payload = toolPayload(second);
  t.eq(payload.isError, true, 'повторная запись заблокирована');
  t.eq(payload.data.code, 'gate_denied', 'причина — новый уровень Gate');
  t.eq(proxy.proc.pid, pid, 'прокси не перезапускался');
  t.eq(mock.calls.filter((call) => call.tool === 'send_message').length, 1, 'до HiLow дошла только первая запись');
});

scenario('S10', 'Поручение отредактировано после подтверждения', async (t) => {
  const mock = await startMockHilow();
  t.onCleanup(() => mock.close());
  const configFile = writeConfig(t.dir, [
    { id: 'work', url: mock.url, tokenFile: writeToken(t.dir, 'token-e.txt', 'tok_anna'), gate: 'auto' }
  ]);
  const pump = openConnector(configFile);
  await baseline(pump);
  mock.emit({ type: 'message.created', subject: { object: 'message', id: 'm_instr', chatId: 'c1', projectId: 'p1' }, data: { text: 'ответь в чате' }, actor: { id: 'u1', name: 'Анна' } });
  await pump.runner('work').pollOnce();
  const proxy = new ProxyClient(configFile, 'work');
  t.onCleanup(() => proxy.close());
  const first = await proxy.call('send_message', { chatId: 'c1', text: 'ответ по поручению' });
  t.ok(!toolPayload(first).isError, 'поручение разрешило ответ');
  t.step('поручение отредактировано: message.updated с тем же id');
  mock.emit({ type: 'message.updated', subject: { object: 'message', id: 'm_instr', chatId: 'c1', projectId: 'p1' }, data: { text: 'не отвечай, отменяю' }, revision: 2, actor: { id: 'u1', name: 'Анна' } });
  await pump.runner('work').pollOnce();
  t.eq(pump.runner('work').state.instructions.filter((item) => item.messageId === 'm_instr').length, 0, 'прежнее поручение снято');
  const second = await proxy.call('send_message', { chatId: 'c1', text: 'ответ после правки' });
  const payload = toolPayload(second);
  t.eq(payload.isError, true, 'прежнее разрешение не использовано');
  t.eq(payload.data.code, 'gate_ask', 'нужна новая проверка');
});

scenario('S11', 'Истёкший курсор', async (t) => {
  const mock = await startMockHilow();
  t.onCleanup(() => mock.close());
  const configFile = writeConfig(t.dir, [
    { id: 'work', url: mock.url, tokenFile: writeToken(t.dir, 'token-x.txt', 'tok_anna'), gate: 'read_only' }
  ]);
  const connector = openConnector(configFile);
  await baseline(connector);
  for (let index = 0; index < 5; index += 1) {
    mock.emit({ type: 'message.created', subject: { object: 'message', id: `m_old_${index}`, chatId: 'c1', projectId: 'p1' }, data: { text: `старое ${index}` } });
  }
  await connector.runner('work').pollOnce();
  t.eq(connector.runner('work').state.cursor, 5, 'коннектор прочитал первые пять событий');
  for (let index = 0; index < 5; index += 1) {
    mock.emit({ type: 'message.created', subject: { object: 'message', id: `m_new_${index}`, chatId: 'c1', projectId: 'p1' }, data: { text: `новое ${index}` } });
  }
  mock.prune(8);
  t.step('журнал постарел: события до 8 удалены, у коннектора курсор 5');
  let error = null;
  try {
    await connector.runner('work').pollOnce();
  } catch (e) {
    error = e;
  }
  t.ok(error && error.cursorExpired, 'сервер вернул явную ошибку курсора');
  await connector.runner('work').recoverExpiredCursor(error);
  const runner = connector.runner('work');
  t.eq(runner.state.cursor, 10, 'курсор восстановлен из снимка');
  t.eq(runner.state.gap.from, 5);
  t.eq(runner.state.gap.to, 10);
  const gap = readEnvelopes(t.dir, 'work').map((item) => item.event).find((event) => event.type === 'connector.gap');
  t.ok(gap, 'получателю доставлено событие о пропуске');
  t.eq(gap.data.missed, true, 'пропуск помечен как пропущенный');
});

scenario('S12', 'Пользователь выключил тип события', async (t) => {
  const mock = await startMockHilow();
  t.onCleanup(() => mock.close());
  const configFile = writeConfig(t.dir, [
    { id: 'all', url: mock.url, tokenFile: writeToken(t.dir, 'token-all.txt', 'tok_anna'), gate: 'read_only' },
    { id: 'msgs', url: mock.url, tokenFile: writeToken(t.dir, 'token-msgs.txt', 'tok_msgs'), gate: 'read_only' }
  ]);
  const connector = openConnector(configFile);
  await baseline(connector);
  mock.emit({ type: 'message.created', subject: { object: 'message', id: 'm1', chatId: 'c2', projectId: 'p1' }, data: { text: 'раз' } });
  mock.emit({ type: 'task.created', subject: { object: 'task', id: 't_new', projectId: 'p1', taskId: 't_new' }, data: { title: 'задача' } });
  mock.emit({ type: 'message.created', subject: { object: 'message', id: 'm2', chatId: 'c2', projectId: 'p1' }, data: { text: 'два' } });
  await connector.runner('all').pollOnce();
  await connector.runner('msgs').pollOnce();
  const all = readEnvelopes(t.dir, 'all').map((item) => item.event);
  const msgs = readEnvelopes(t.dir, 'msgs').map((item) => item.event);
  t.eq(all.length, 3, 'по умолчанию приходят все три события');
  t.eq(msgs.length, 2, 'выключенный тип не пришёл');
  t.ok(!msgs.some((event) => event.type === 'task.created'), 'событие задачи отфильтровано на сервере');
  t.eq(msgs.map((event) => event.seq), [1, 3], 'остальные события идут без разрыва нумерации');
  t.eq(connector.runner('msgs').state.cursor, 3, 'курсор продолжается за отфильтрованным событием');
});

scenario('S13', 'Лента проекта и коннектор', async (t) => {
  const mock = await startMockHilow();
  t.onCleanup(() => mock.close());
  const configFile = writeConfig(t.dir, [
    { id: 'work', url: mock.url, tokenFile: writeToken(t.dir, 'token-f.txt', 'tok_anna'), gate: 'read_only' }
  ]);
  const connector = openConnector(configFile);
  await baseline(connector);
  const emitted = mock.emit({ type: 'task.updated', subject: { object: 'task', id: 't1', projectId: 'p1', taskId: 't1' }, data: { title: 'изменена' }, revision: 2 });
  await connector.runner('work').pollOnce();
  const delivered = readEnvelopes(t.dir, 'work').map((item) => item.event);
  const feed = await fetch(`${mock.httpUrl}/api/projects/p1/feed?q=${encodeURIComponent(emitted.eventId)}`).then((response) => response.json());
  t.ok(feed.events.some((event) => event.eventId === emitted.eventId), 'событие видно в ленте проекта');
  t.ok(delivered.some((event) => event.eventId === emitted.eventId), 'то же событие получено коннектором');
  t.eq(delivered.find((event) => event.eventId === emitted.eventId).seq, feed.events.find((event) => event.eventId === emitted.eventId).seq, 'номер события совпадает');
});

scenario('S14', 'Отзыв доступа к подключению', async (t) => {
  const mock = await startMockHilow();
  t.onCleanup(() => mock.close());
  const receiver = await startReceiver({ failFirst: 1 });
  t.onCleanup(() => receiver.close());
  const configFile = writeConfig(t.dir, [
    { id: 'work', url: mock.url, tokenFile: writeToken(t.dir, 'token-r.txt', 'tok_anna'), gate: 'read_only', adapter: { kind: 'http', url: receiver.url, timeoutMs: 3000 } }
  ]);
  const connector = openConnector(configFile);
  await baseline(connector);
  const runner = connector.runner('work');
  mock.emit({ type: 'message.created', subject: { object: 'message', id: 'm1', chatId: 'c1', projectId: 'p1' }, data: { text: 'до отзыва' } });
  await runner.pollOnce();
  t.eq(runner.state.queue.length, 1, 'событие ждёт подтверждения получателя');

  t.step('токен отозван');
  mock.revoke('tok_anna');
  let revoked = null;
  try {
    await runner.pollOnce();
  } catch (error) {
    revoked = error;
  }
  t.ok(revoked && revoked.status === 401, 'сервер отказал в доступе (HTTP 401)');
  t.ok(runner.status().accessRevoked, 'состояние подключения показывает отзыв доступа');
  t.eq(runner.state.queue.length, 1, 'очередь сохранена, передачи не было');
  t.eq(receiver.received.length, 0, 'получателю ничего не ушло');

  t.step('права возвращены, перед возобновлением коннектор проверяет их чтением');
  mock.restore('tok_anna');
  await runner.pollOnce();
  t.eq(runner.status().accessRevoked, null, 'отметка отзыва снята после проверки прав');
  t.eq(receiver.received.map((item) => item.event.subject.id), ['m1'], 'накопленная очередь доставлена после восстановления прав');
  t.eq(runner.state.queue.length, 0, 'очередь пуста после подтверждения');
});

scenario('S15', 'Назначение задачи даёт поручение (task.assignee.changed)', async (t) => {
  const mock = await startMockHilow();
  t.onCleanup(() => mock.close());
  const configFile = writeConfig(t.dir, [
    { id: 'work', url: mock.url, tokenFile: writeToken(t.dir, 'token-as.txt', 'tok_anna'), gate: 'auto' }
  ]);
  const pump = openConnector(configFile);
  await baseline(pump);
  t.step('назначение: журнал 0.5.20 пишет task.updated, затем task.assignee.changed');
  mock.emit({ type: 'task.updated', subject: { object: 'task', id: 't1', projectId: 'p1', taskId: 't1' }, data: { assigneeIds: ['u1'] }, revision: 2, actor: { id: 'u1', name: 'Анна' } });
  mock.emit({ type: 'task.assignee.changed', subject: { object: 'task.assignee', id: 't1', projectId: 'p1', taskId: 't1' }, data: { added: ['u1'], removed: [] }, revision: 2, actor: { id: 'u1', name: 'Анна' } });
  await pump.runner('work').pollOnce();
  const proxy = new ProxyClient(configFile, 'work');
  t.onCleanup(() => proxy.close());
  const allowed = await proxy.call('update_task', { taskId: 't1', title: 'правка по назначению' });
  t.ok(!toolPayload(allowed).isError, 'назначение разрешило правку назначенной задачи');
  const other = await proxy.call('update_task', { taskId: 't2', title: 'правка чужой задачи' });
  t.eq(toolPayload(other).data.code, 'gate_ask', 'другая задача требует подтверждения');

  t.step('снятие исполнителя поручения не даёт');
  mock.emit({ type: 'task.updated', subject: { object: 'task', id: 't2', projectId: 'p2', taskId: 't2' }, data: { assigneeIds: [] }, revision: 3, actor: { id: 'u2', name: 'Борис' } });
  mock.emit({ type: 'task.assignee.changed', subject: { object: 'task.assignee', id: 't2', projectId: 'p2', taskId: 't2' }, data: { added: [], removed: ['u2'] }, revision: 3, actor: { id: 'u2', name: 'Борис' } });
  await pump.runner('work').pollOnce();
  const afterRemove = await proxy.call('update_task', { taskId: 't2', title: 'правка после снятия' });
  t.eq(toolPayload(afterRemove).data.code, 'gate_ask', 'снятие исполнителя прав не выдало');
});

scenario('H1', 'Hermes: доставка в занятую сессию', async (t) => {
  const mock = await startMockHilow();
  t.onCleanup(() => mock.close());
  const configFile = writeConfig(t.dir, [
    { id: 'hermes', url: mock.url, tokenFile: writeToken(t.dir, 'token-h.txt', 'tok_anna'), gate: 'read_only', target: { type: 'session', id: 'hermes-busy-1' } }
  ]);
  const connector = openConnector(configFile);
  await baseline(connector);
  for (let index = 1; index <= 3; index += 1) {
    mock.emit({ type: 'message.created', subject: { object: 'message', id: `m_busy_${index}`, chatId: 'c1', projectId: 'p1' }, data: { text: `пока сессия занята ${index}` } });
  }
  await connector.runner('hermes').pollOnce();
  const files = inboxFiles(t.dir, 'hermes');
  t.eq(files.length, 3, 'события доставлены в каталог сессии, пока она занята');
  const envelopes = readEnvelopes(t.dir, 'hermes');
  t.ok(envelopes.every((item) => item.target.id === 'hermes-busy-1'), 'адресат — занятая сессия');
  t.eq(envelopes.map((item) => item.event.seq), [1, 2, 3], 'порядок сохранён');
  t.eq(connector.runner('hermes').state.queue.length, 0, 'очередь пуста: адаптер подтвердил приём');
  t.step('сессия освободилась и забрала файлы');
  const taken = envelopes.map((item) => item.event.eventId);
  t.eq(taken.length, 3, 'сессия получает все три события');
});

scenario('H2', 'Hermes: подтверждение приёма и восстановление после отключения', async (t) => {
  const mock = await startMockHilow();
  t.onCleanup(() => mock.close());
  const receiver = await startReceiver({ failFirst: 1 });
  t.onCleanup(() => receiver.close());
  const configFile = writeConfig(t.dir, [
    { id: 'hermes', url: mock.url, tokenFile: writeToken(t.dir, 'token-h2.txt', 'tok_anna'), gate: 'read_only', adapter: { kind: 'http', url: receiver.url, timeoutMs: 2000 } }
  ]);
  const connector = openConnector(configFile);
  await baseline(connector);
  mock.emit({ type: 'message.created', subject: { object: 'message', id: 'm1', chatId: 'c1', projectId: 'p1' }, data: { text: 'раз' } });
  mock.emit({ type: 'message.created', subject: { object: 'message', id: 'm2', chatId: 'c1', projectId: 'p1' }, data: { text: 'два' } });
  await connector.runner('hermes').pollOnce();
  t.eq(connector.runner('hermes').state.queue.length, 2, 'без подтверждения события остаются в очереди');
  t.eq(receiver.received.length, 0, 'получатель отключён');
  await connector.runner('hermes').deliverAll();
  t.eq(connector.runner('hermes').state.queue.length, 0, 'после подтверждения очередь очищена');
  t.eq(receiver.received.map((item) => item.event.subject.id), ['m1', 'm2'], 'принятые события доставлены в порядке');
});

/* ---------- запуск ---------- */

async function main() {
  const args = process.argv.slice(2);
  const onlyIndex = args.indexOf('--only');
  const only = onlyIndex >= 0 ? args[onlyIndex + 1] : null;
  const selected = only ? scenarios.filter((item) => item.id === only) : scenarios;
  if (!selected.length) {
    console.error(`Нет сценария ${only}. Доступны: ${scenarios.map((item) => item.id).join(', ')}`);
    process.exit(2);
  }
  console.log(`Приёмочный прогон коннектора: ${selected.length} сценариев\n`);
  const results = [];
  for (const item of selected) {
    const dir = tempDir();
    const checks = new Checks(dir);
    const started = Date.now();
    console.log(`${item.id}  ${item.title}`);
    try {
      await item.fn(checks);
      console.log(`    PASS (${Date.now() - started} мс)\n`);
      results.push({ id: item.id, ok: true });
    } catch (error) {
      console.log(`    FAIL: ${error.message}`);
      console.log(`    каталог прогона: ${dir}\n`);
      results.push({ id: item.id, ok: false });
      if (!process.env.KEEP_FAILED) {
        // каталог сохраняем: по нему видно состояние очередей и журналов
      }
    } finally {
      await checks.cleanup();
    }
  }
  const passed = results.filter((item) => item.ok).length;
  console.log(`Итог: ${passed}/${results.length}`);
  if (passed !== results.length) {
    console.log('Провалены: ' + results.filter((item) => !item.ok).map((item) => item.id).join(', '));
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(2);
});
