/* Модульные проверки коннектора: очередь, курсор, дедупликация, Gate, восстановление.
   Запуск: npm test (node --test). Лицензия HAC-1.0. */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConnectionRunner, Connector } from '../src/connector.mjs';
import { HilowError } from '../src/hilow.mjs';
import { GateStore } from '../src/gate-store.mjs';
import { sendJournalEntry } from '../src/gate.mjs';
import { sha256 } from '../src/store.mjs';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hilow-conn-'));
}

function makeConnection(dir, overrides = {}) {
  return {
    connectionId: 'work',
    mcpUrl: 'http://test.local/mcp',
    token: 'test-token',
    target: { type: 'session', id: 'hermes-1' },
    gate: 'read_only',
    enabled: true,
    adapter: { kind: 'spool', dir: path.join(dir, 'inbox') },
    poll: { timeoutSeconds: 1, limit: 50, minIntervalMs: 50, backoffMaxMs: 500 },
    autoWindowMinutes: 120,
    stateDir: dir,
    ...overrides
  };
}

class FakeClient {
  constructor({ pages = [], snapshot = { cursor: 0, projects: [], tasks: [], chats: [], messages: {} }, errors = [], snapshotErrors = [] } = {}) {
    this.pages = pages.slice();
    this.snapshot = snapshot;
    this.errors = errors.slice();
    this.snapshotErrors = snapshotErrors.slice();
    this.polls = [];
    this.calls = [];
  }

  async waitForEvents(cursor) {
    this.polls.push(cursor);
    const error = this.errors.shift();
    if (error) throw error;
    return this.pages.shift() || { events: [], nextCursor: cursor, hasMore: false };
  }

  async getSnapshot() {
    const error = this.snapshotErrors.shift();
    if (error) throw error;
    return this.snapshot;
  }

  async callTool(name, args) {
    this.calls.push({ name, args });
    return { ok: true, name };
  }
}

class FakeAdapter {
  constructor({ fail = false } = {}) {
    this.kind = 'fake';
    this.fail = fail;
    this.delivered = [];
    this.envelopes = [];
    this.attempts = 0;
  }

  async available() {
    return true;
  }

  async deliver(envelope) {
    this.attempts += 1;
    if (this.fail) throw new Error('получатель выключен');
    this.delivered.push(envelope.event);
    this.envelopes.push(envelope);
    return { ok: true };
  }
}

function event(seq, overrides = {}) {
  return {
    eventId: `ev_${seq}`,
    seq,
    type: 'message.created',
    at: new Date().toISOString(),
    actor: { id: 'u1', name: 'Анна' },
    subject: { object: 'message', id: `m_${seq}`, chatId: 'c1' },
    data: { text: `сообщение ${seq}` },
    revision: 1,
    ...overrides
  };
}

test('первый старт: стартовый курсор из снимка, история не доставляется', async () => {
  const dir = tempDir();
  const client = new FakeClient({ snapshot: { cursor: 42, projects: [{ id: 'p1' }], tasks: [], chats: [], messages: {} } });
  const adapter = new FakeAdapter();
  const runner = new ConnectionRunner({ connection: makeConnection(dir), client, adapter });
  await runner.baseline();
  assert.equal(runner.state.cursor, 42);
  assert.equal(adapter.delivered.length, 0);
  assert.ok(fs.existsSync(path.join(dir, 'snapshot.json')));
  assert.ok(fs.existsSync(path.join(dir, 'state.json')));
});

test('пакет и курсор сохраняются до доставки: сбой адаптера не теряет события', async () => {
  const dir = tempDir();
  const client = new FakeClient({
    snapshot: { cursor: 10 },
    pages: [{ events: [event(11), event(12)], nextCursor: 12, hasMore: false }]
  });
  const adapter = new FakeAdapter({ fail: true });
  const runner = new ConnectionRunner({ connection: makeConnection(dir), client, adapter });
  await runner.baseline();
  await runner.pollOnce();
  assert.equal(runner.state.cursor, 12, 'курсор сохранён вместе с пакетом');
  assert.equal(runner.state.queue.length, 2);
  assert.equal(adapter.delivered.length, 0);

  const good = new FakeAdapter();
  const restarted = new ConnectionRunner({ connection: makeConnection(dir), client: new FakeClient(), adapter: good });
  assert.equal(restarted.state.queue.length, 2, 'очередь пережила перезапуск');
  await restarted.deliverAll();
  assert.deepEqual(good.delivered.map((e) => e.seq), [11, 12]);
  assert.equal(restarted.state.queue.length, 0);
});

test('повторная выдача с тем же eventId не дублирует доставку', async () => {
  const dir = tempDir();
  const client = new FakeClient({
    snapshot: { cursor: 0 },
    pages: [
      { events: [event(1)], nextCursor: 1, hasMore: false },
      { events: [event(1)], nextCursor: 1, hasMore: false }
    ]
  });
  const adapter = new FakeAdapter();
  const runner = new ConnectionRunner({ connection: makeConnection(dir), client, adapter });
  await runner.baseline();
  await runner.pollOnce();
  await runner.pollOnce();
  assert.equal(adapter.delivered.length, 1);
  assert.equal(runner.state.delivered.ev_1 !== undefined, true);
});

test('собственное действие помечается по журналу отправок', async () => {
  const dir = tempDir();
  const text = 'выложено';
  const gate = new GateStore(dir);
  gate.recordSend(sendJournalEntry({ tool: 'send_message', args: { chatId: 'c1', text }, actorId: 'u1' }));
  const client = new FakeClient({
    snapshot: { cursor: 0 },
    pages: [{ events: [event(5, { data: { text } })], nextCursor: 5, hasMore: false }]
  });
  const adapter = new FakeAdapter();
  const runner = new ConnectionRunner({ connection: makeConnection(dir), client, adapter });
  await runner.baseline();
  await runner.pollOnce();
  assert.equal(adapter.delivered[0].isOwnAction, true);
});

test('read_only: чтение разрешено, запись запрещена', () => {
  const dir = tempDir();
  const runner = new ConnectionRunner({ connection: makeConnection(dir, { gate: 'read_only' }), client: new FakeClient(), adapter: new FakeAdapter() });
  assert.equal(runner.evaluate('list_tasks', {}).result, 'allow');
  assert.throws(() => runner.evaluate('send_message', { chatId: 'c1', text: 'привет' }), (e) => e.code === 'gate_denied');
});

test('read_only: чтение разрешено и для инструментов без читаемого префикса', () => {
  const dir = tempDir();
  const runner = new ConnectionRunner({ connection: makeConnection(dir, { gate: 'read_only' }), client: new FakeClient(), adapter: new FakeAdapter() });
  for (const tool of ['search', 'project_report', 'file_versions']) {
    assert.equal(runner.evaluate(tool, {}).result, 'allow', tool + ' — чтение');
  }
});

test('auto: поручение в чате разрешает ответ, чужой чат требует подтверждения', () => {
  const dir = tempDir();
  const now = Date.now();
  const runner = new ConnectionRunner({ connection: makeConnection(dir, { gate: 'auto' }), client: new FakeClient(), adapter: new FakeAdapter() });
  runner.state.instructions = [{
    kind: 'chat_message', chatId: 'c1', eventId: 'ev_100', at: new Date(now - 1000).toISOString(),
    type: 'message.created', actorId: 'u1'
  }];
  assert.equal(runner.evaluate('send_message', { chatId: 'c1', text: 'ответ' }).result, 'allow');
  let approvalId = null;
  try {
    runner.evaluate('send_message', { chatId: 'c2', text: 'ответ' });
    assert.fail('ожидалось подтверждение');
  } catch (e) {
    assert.equal(e.code, 'gate_ask');
    approvalId = e.approvalId;
  }
  runner.approve(approvalId);
  assert.equal(runner.evaluate('send_message', { chatId: 'c2', text: 'ответ' }).result, 'allow');
  assert.throws(
    () => runner.evaluate('send_message', { chatId: 'c2', text: 'другой текст' }),
    (e) => e.code === 'gate_ask',
    'изменение аргументов требует новой проверки'
  );
});

test('full: неизвестный инструмент разрешён, права проверяет сервер', () => {
  const dir = tempDir();
  const runner = new ConnectionRunner({ connection: makeConnection(dir, { gate: 'full' }), client: new FakeClient(), adapter: new FakeAdapter() });
  assert.equal(runner.evaluate('frobnicate', {}).result, 'allow');
});

test('истёкший курсор: снимок, фиксация пропуска, продолжение', async () => {
  const dir = tempDir();
  const client = new FakeClient({ snapshot: { cursor: 50, projects: [], tasks: [], chats: [], messages: {} } });
  const adapter = new FakeAdapter();
  const runner = new ConnectionRunner({ connection: makeConnection(dir), client, adapter });
  runner.state.cursor = 10;
  runner.save();
  await runner.recoverExpiredCursor(new HilowError('Курсор истёк', { code: 'cursor_expired' }));
  assert.equal(runner.state.cursor, 50);
  assert.deepEqual(runner.state.gap.from, 10);
  assert.deepEqual(runner.state.gap.to, 50);
  assert.equal(adapter.delivered.length, 1);
  assert.equal(adapter.delivered[0].type, 'connector.gap');
  assert.equal(adapter.delivered[0].data.missed, true);
});

test('отзыв доступа останавливает передачу, возобновление — после проверки прав', async () => {
  const dir = tempDir();
  const client = new FakeClient({
    snapshot: { cursor: 0 },
    pages: [{ events: [event(1)], nextCursor: 1, hasMore: false }]
  });
  const failing = new FakeAdapter({ fail: true });
  const runner = new ConnectionRunner({ connection: makeConnection(dir), client, adapter: failing });
  await runner.baseline();
  await runner.pollOnce();
  assert.equal(runner.state.queue.length, 1, 'событие ждёт подтверждения получателя');

  client.errors.push(new HilowError('Токен недействителен', { status: 401 }));
  await assert.rejects(() => runner.pollOnce(), (e) => e.status === 401);
  assert.equal(runner.state.queue.length, 1, 'при отзыве доступа очередь сохранена');
  assert.equal(runner.status().accessRevoked.status, 401, 'отзыв виден в состоянии подключения');

  client.snapshotErrors.push(new HilowError('Токен недействителен', { status: 401 }));
  const attemptsBefore = failing.attempts;
  await assert.rejects(() => runner.pollOnce(), (e) => e.code === 'access_revoked');
  assert.equal(failing.attempts, attemptsBefore, 'пока права не подтверждены, доставки нет');
  assert.ok(runner.state.accessRevoked, 'отметка отзыва сохраняется');

  const good = new FakeAdapter();
  runner.adapter = good;
  assert.equal(await runner.pollOnce(), 0);
  assert.equal(runner.state.accessRevoked, null, 'после проверки прав отметка снята');
  assert.deepEqual(good.delivered.map((e) => e.seq), [1], 'накопленная очередь доставлена');
});

test('wait_for_events получает сохранённый курсор после перезапуска', async () => {
  const dir = tempDir();
  const first = new FakeClient({ snapshot: { cursor: 7 }, pages: [{ events: [event(8)], nextCursor: 8, hasMore: false }] });
  const runner = new ConnectionRunner({ connection: makeConnection(dir), client: first, adapter: new FakeAdapter() });
  await runner.baseline();
  await runner.pollOnce();
  const second = new FakeClient();
  const restarted = new ConnectionRunner({ connection: makeConnection(dir), client: second, adapter: new FakeAdapter() });
  await restarted.pollOnce();
  assert.equal(second.polls[0], 8);
});

test('sha256 стабилен для журнала отправок', () => {
  assert.equal(sha256('текст'), sha256('текст'));
  assert.notEqual(sha256('текст'), sha256('текст '));
});

test('своё действие не создаёт поручения на следующий ответ', async () => {
  const dir = tempDir();
  const text = 'ответ агента';
  const gate = new GateStore(dir);
  gate.recordSend(sendJournalEntry({ tool: 'send_message', args: { chatId: 'c1', text }, actorId: 'u1' }));
  const client = new FakeClient({
    snapshot: { cursor: 0 },
    pages: [{ events: [event(1, { data: { text } })], nextCursor: 1, hasMore: false }]
  });
  const runner = new ConnectionRunner({ connection: makeConnection(dir, { gate: 'auto' }), client, adapter: new FakeAdapter() });
  await runner.baseline();
  await runner.pollOnce();
  assert.equal(runner.state.instructions.length, 0, 'собственное сообщение не расширяет поручение');
});

/* Комментарий к задаче приходит как message.created с taskId и без chatId.
   Его тоже нужно сверять с журналом отправок add_comment, иначе свой комментарий
   агента создаёт себе новое поручение (решение 14, контракт 4.5). */
test('своё действие в чате задачи помечается по журналу отправок', async () => {
  const dir = tempDir();
  const text = 'ответ по задаче';
  const gate = new GateStore(dir);
  gate.recordSend(sendJournalEntry({ tool: 'add_comment', args: { taskId: 't1', text }, actorId: 'u1' }));
  const client = new FakeClient({
    snapshot: { cursor: 0 },
    pages: [{ events: [event(6, { subject: { object: 'message', id: 'm_task_own', taskId: 't1', projectId: 'p1' }, data: { text } })], nextCursor: 6, hasMore: false }]
  });
  const adapter = new FakeAdapter();
  const runner = new ConnectionRunner({ connection: makeConnection(dir), client, adapter });
  await runner.baseline();
  await runner.pollOnce();
  assert.equal(adapter.delivered[0].isOwnAction, true);
});

test('своё сообщение в чате задачи не создаёт поручения', async () => {
  const dir = tempDir();
  const text = 'ответ по задаче';
  const gate = new GateStore(dir);
  gate.recordSend(sendJournalEntry({ tool: 'add_comment', args: { taskId: 't1', text }, actorId: 'u1' }));
  const client = new FakeClient({
    snapshot: { cursor: 0 },
    pages: [{ events: [event(7, { subject: { object: 'message', id: 'm_task_own2', taskId: 't1', projectId: 'p1' }, data: { text } })], nextCursor: 7, hasMore: false }]
  });
  const runner = new ConnectionRunner({ connection: makeConnection(dir, { gate: 'auto' }), client, adapter: new FakeAdapter() });
  await runner.baseline();
  await runner.pollOnce();
  assert.equal(runner.state.instructions.length, 0, 'собственный комментарий не расширяет поручение');
});

test('правка поручения снимает прежнее разрешение', async () => {
  const dir = tempDir();
  const client = new FakeClient({
    snapshot: { cursor: 0 },
    pages: [
      { events: [event(1, { subject: { object: 'message', id: 'm_instr', chatId: 'c1' }, data: { text: 'ответь' } })], nextCursor: 1, hasMore: false },
      { events: [event(2, { type: 'message.updated', subject: { object: 'message', id: 'm_instr', chatId: 'c1' }, data: { text: 'не отвечай' }, revision: 2 })], nextCursor: 2, hasMore: false }
    ]
  });
  const runner = new ConnectionRunner({ connection: makeConnection(dir, { gate: 'auto' }), client, adapter: new FakeAdapter() });
  await runner.baseline();
  await runner.pollOnce();
  assert.equal(runner.state.instructions.length, 1, 'поручение получено');
  await runner.pollOnce();
  assert.equal(runner.state.instructions.length, 0, 'правка поручения сняла разрешение');
});

test('решение по подтверждению подхватывается из другого процесса', () => {
  const dir = tempDir();
  const writer = new GateStore(dir);
  const approval = writer.createApproval({ tool: 'send_message', argsFingerprint: 'x', reason: 'проверка' });
  const reader = new GateStore(dir);
  assert.equal(reader.data.approvals[0].status, 'pending');
  writer.decide(approval.id, 'approved');
  reader.refresh();
  assert.equal(reader.data.approvals[0].status, 'approved');
});

test('на простое отметка опроса сохраняется: status после перезапуска знает о связи', async () => {
  const dir = tempDir();
  const client = new FakeClient({ snapshot: { cursor: 7 } });
  const runner = new ConnectionRunner({ connection: makeConnection(dir), client, adapter: new FakeAdapter() });
  await runner.baseline();
  await runner.pollOnce();
  assert.equal(client.polls.length, 1);
  assert.ok(runner.state.lastPollAt, 'отметка опроса выставлена');
  const restarted = new ConnectionRunner({ connection: makeConnection(dir), client: new FakeClient({}), adapter: new FakeAdapter() });
  assert.equal(restarted.status().lastPollAt, runner.state.lastPollAt, 'отметка пережила перезапуск без новых событий');
  assert.equal(restarted.status().cursor, 7, 'курсор не сдвинулся на простое');
});

test('новый маршрут применяется к новым событиям, накопленная очередь остаётся на прежнем', async () => {
  const dir = tempDir();
  const client = new FakeClient({
    snapshot: { cursor: 0 },
    pages: [
      { events: [event(1)], nextCursor: 1, hasMore: false },
      { events: [event(2)], nextCursor: 2, hasMore: false }
    ]
  });
  const failing = new FakeAdapter({ fail: true });
  const runner = new ConnectionRunner({ connection: makeConnection(dir), client, adapter: failing });
  await runner.baseline();
  await runner.pollOnce();
  assert.equal(runner.state.queue.length, 1, 'событие осталось в очереди при сбое получателя');

  runner.connection.target = { type: 'session', id: 'hermes-2' };
  const good = new FakeAdapter();
  runner.adapter = good;
  await runner.deliverAll();
  assert.equal(good.envelopes.length, 1);
  assert.equal(good.envelopes[0].target.id, 'hermes-1',
    'событие, принятое до смены маршрута, уходит на прежний адрес');

  await runner.pollOnce();
  assert.equal(good.envelopes.length, 2);
  assert.equal(good.envelopes[1].target.id, 'hermes-2', 'новое событие идёт на новый маршрут');
  assert.deepEqual(runner.state.queuedTargets, {}, 'отметки маршрутов сняты после доставки');
});

test('журнал решения Gate содержит исходное событие-основание', async () => {
  const dir = tempDir();
  const now = Date.now();
  const runner = new ConnectionRunner({ connection: makeConnection(dir, { gate: 'auto' }), client: new FakeClient(), adapter: new FakeAdapter() });
  runner.state.instructions = [{
    kind: 'chat_message', chatId: 'c1', eventId: 'ev_100', at: new Date(now - 1000).toISOString(),
    type: 'message.created', actorId: 'u1'
  }];
  const decision = runner.evaluate('send_message', { chatId: 'c1', text: 'ответ' });
  assert.equal(decision.result, 'allow');
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'gate.json'), 'utf8'));
  const record = saved.decisions[saved.decisions.length - 1];
  assert.equal(record.eventId, 'ev_100', 'в журнале решений указано событие, выдавшее поручение');
  assert.equal(record.tool, 'send_message');
  assert.equal(record.result, 'allow');
});

/* Отказ одного подключения не должен задерживать остальные (контракт, раздел 2).
   Проверяем обе точки: старт процесса и цикл приёма. */
class BrokenClient {
  constructor(message = 'токен отозван') { this.message = message; }
  async getSnapshot() { throw new HilowError(this.message, { status: 401, code: 'unauthorized' }); }
  async waitForEvents() { throw new HilowError(this.message, { status: 401, code: 'unauthorized' }); }
}

function twoConnections() {
  const root = tempDir();
  const bad = makeConnection(tempDir(), { connectionId: 'bad' });
  const good = makeConnection(tempDir(), { connectionId: 'good' });
  const clients = {
    bad: new BrokenClient(),
    good: new FakeClient({ pages: [{ events: [event(1)], nextCursor: 1, hasMore: false }], snapshot: { cursor: 0, projects: [], tasks: [], chats: [] } })
  };
  const adapters = { bad: new FakeAdapter(), good: new FakeAdapter() };
  const connector = new Connector({
    config: { configPath: null, stateDir: root, connections: [bad, good] },
    clientFactory: (connection) => clients[connection.connectionId],
    adapterFactory: (connection) => adapters[connection.connectionId]
  });
  return { connector, adapters };
}

test('сбой одного подключения не мешает старту остальных', async () => {
  const { connector } = twoConnections();
  const failures = await connector.init();
  assert.equal(failures.length, 1);
  assert.equal(failures[0].connectionId, 'bad');
  assert.equal(connector.runner('good').state.cursor, 0, 'здоровое подключение получило стартовый курсор');
  assert.equal(connector.runner('bad').state.cursor, null, 'сломанное подключение не притворяется готовым');
  const badStatus = connector.status().find((item) => item.connectionId === 'bad');
  assert.equal(badStatus.accessRevoked.status, 401, 'причина отказа видна в состоянии подключения');
});

test('сбой одного подключения не останавливает цикл остальных', async () => {
  const { connector, adapters } = twoConnections();
  await connector.init();
  const results = await connector.run({ once: true });
  const byId = Object.fromEntries(results.map((item) => [item.connectionId, item]));
  assert.equal(byId.bad.ok, false, 'сломанное подключение отчиталось об ошибке');
  assert.equal(byId.good.ok, true, 'здоровое подключение отработало цикл');
  assert.equal(adapters.good.delivered.length, 1, 'событие здорового подключения доставлено');
  assert.equal(connector.runner('good').state.delivered.ev_1 != null, true, 'курсор здорового подключения сдвинут');
});

/* Сообщение в чате задачи HiLow присылает без chatId, с taskId (журнал 0.5.19).
   Ответ на него — комментарий к этой задаче; правка задачи из сообщения не следует:
   для неё контракт (раздел 3) требует отдельного основания. */
test('auto: сообщение в чате задачи разрешает комментарий, но не правку задачи', async () => {
  const dir = tempDir();
  const client = new FakeClient({
    snapshot: { cursor: 0 },
    pages: [{
      events: [event(1, {
        subject: { object: 'message', id: 'm_task_msg', taskId: 't1', projectId: 'p1' },
        data: { text: 'ответь по задаче' }
      })],
      nextCursor: 1,
      hasMore: false
    }]
  });
  const runner = new ConnectionRunner({ connection: makeConnection(dir, { gate: 'auto' }), client, adapter: new FakeAdapter() });
  await runner.baseline();
  await runner.pollOnce();
  assert.equal(runner.state.instructions.length, 1, 'поручение из чата задачи получено');
  assert.equal(runner.state.instructions[0].taskId, 't1');
  assert.equal(runner.state.instructions[0].chatId, null);
  assert.equal(runner.evaluate('add_comment', { taskId: 't1', text: 'ответ' }).result, 'allow',
    'ответ в чате задачи разрешён');
  assert.throws(() => runner.evaluate('update_task', { taskId: 't1', title: 'закрыть' }),
    (e) => e.code === 'gate_ask', 'правка задачи из сообщения требует отдельного основания');
  assert.throws(() => runner.evaluate('add_comment', { taskId: 't2', text: 'ответ' }),
    (e) => e.code === 'gate_ask', 'чужая задача требует подтверждения');
});

test('auto: сообщение в чате не расширяет поручение до правки задачи', () => {
  const dir = tempDir();
  const now = Date.now();
  const runner = new ConnectionRunner({ connection: makeConnection(dir, { gate: 'auto' }), client: new FakeClient(), adapter: new FakeAdapter() });
  runner.state.instructions = [{
    kind: 'chat_message', chatId: 'c1', taskId: 't1', messageId: 'm1', eventId: 'ev_100',
    at: new Date(now - 1000).toISOString(), type: 'message.created', actorId: 'u1'
  }];
  assert.equal(runner.evaluate('send_message', { chatId: 'c1', text: 'ответ' }).result, 'allow');
  assert.equal(runner.evaluate('add_comment', { taskId: 't1', text: 'ответ' }).result, 'allow');
  assert.throws(() => runner.evaluate('update_task', { taskId: 't1', title: 'правка' }),
    (e) => e.code === 'gate_ask', 'изменение задачи требует отдельного основания');
  assert.throws(() => runner.evaluate('add_comment', { taskId: 't2', text: 'ответ' }),
    (e) => e.code === 'gate_ask', 'чужая задача требует подтверждения');
});


test('событие с устаревшей ревизией не доставляется: состояние сущности уже новее', async () => {
  const dir = tempDir();
  const client = new FakeClient({
    snapshot: { cursor: 1, projects: [], tasks: [], chats: [], messages: {} },
    pages: [
      { events: [event(2, { type: 'task.updated', subject: { object: 'task', id: 't1' }, revision: 5 })], nextCursor: 2, hasMore: false },
      { events: [event(3, { type: 'task.updated', subject: { object: 'task', id: 't1' }, revision: 4 })], nextCursor: 3, hasMore: false },
      { events: [event(4, { type: 'task.updated', subject: { object: 'task', id: 't1' }, revision: 6 })], nextCursor: 4, hasMore: false }
    ]
  });
  const adapter = new FakeAdapter();
  const runner = new ConnectionRunner({ connection: makeConnection(dir), client, adapter });
  await runner.baseline();
  await runner.pollOnce();
  await runner.pollOnce();
  await runner.pollOnce();
  assert.deepEqual(adapter.delivered.map((item) => item.seq), [2, 4], 'ревизия 4 старше 5 — не доставлена, 6 доставлена');
  assert.equal(runner.state.revisions['task:t1'], 6);
  assert.equal(runner.state.cursor, 4, 'курсор проходит и устаревшее событие');
  const restarted = new ConnectionRunner({ connection: makeConnection(dir), client: new FakeClient({}), adapter: new FakeAdapter() });
  assert.equal(restarted.state.revisions['task:t1'], 6, 'ревизия переживает перезапуск');
});

/* Назначение задачи приходит событием матрицы task.assignee.changed (docs/EVENTS.md);
   поручение даёт добавление исполнителя, снятие — нет (раздел 3 контракта). */
test('auto: назначение задачи событием task.assignee.changed разрешает правки', async () => {
  const dir = tempDir();
  const client = new FakeClient({
    snapshot: { cursor: 0 },
    pages: [{ events: [event(1, {
      type: 'task.assignee.changed',
      subject: { object: 'task.assignee', id: 't1', taskId: 't1', projectId: 'p1' },
      data: { added: ['u_agent'], removed: [] }
    })], nextCursor: 1, hasMore: false }]
  });
  const runner = new ConnectionRunner({ connection: makeConnection(dir, { gate: 'auto' }), client, adapter: new FakeAdapter() });
  await runner.baseline();
  await runner.pollOnce();
  assert.equal(runner.state.instructions.length, 1, 'назначение дало поручение');
  assert.equal(runner.state.instructions[0].taskId, 't1');
  assert.equal(runner.evaluate('update_task', { taskId: 't1', title: 'правка' }).result, 'allow', 'назначенная задача разрешает правку');
  assert.throws(() => runner.evaluate('update_task', { taskId: 't2', title: 'правка' }), (e) => e.code === 'gate_ask', 'чужая задача требует подтверждения');
});

test('auto: снятие исполнителя поручение не выдаёт', async () => {
  const dir = tempDir();
  const client = new FakeClient({
    snapshot: { cursor: 0 },
    pages: [{ events: [event(1, {
      type: 'task.assignee.changed',
      subject: { object: 'task.assignee', id: 't1', taskId: 't1', projectId: 'p1' },
      data: { added: [], removed: ['u_agent'] }
    })], nextCursor: 1, hasMore: false }]
  });
  const runner = new ConnectionRunner({ connection: makeConnection(dir, { gate: 'auto' }), client, adapter: new FakeAdapter() });
  await runner.baseline();
  await runner.pollOnce();
  assert.equal(runner.state.instructions.length, 0, 'снятие исполнителя не даёт прав');
});
