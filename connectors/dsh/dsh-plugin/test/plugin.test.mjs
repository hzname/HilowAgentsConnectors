/* Модульные проверки DSH-плагина коннектора: формат событий, пачка, доставка
   в агента (followup + flush), перенос файлов, повтор без дублей, ожидание
   сессии. Лицензия HilowAgentsConnectors License 1.0 (LicenseRef-HAC-1.0). */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildMessage, deliverPending, formatBatch, formatEvent, isImportantEvent } from '../src/index.mjs';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hilow-plugin-'));
}

function envelope(seq, type, extra = {}) {
  return {
    connectionId: 'dsh-main',
    target: { type: 'session', id: 'sess-1' },
    deliveredAt: '2026-12-16T19:00:00.000Z',
    event: {
      eventId: `ev_${seq}`,
      seq,
      type,
      at: '2026-12-16T19:00:00.000Z',
      actor: { id: 'u1', name: 'Администратор' },
      subject: { object: 'task', id: 't1', code: 'HQA-1', title: 'Задача' },
      data: {},
      ...extra
    }
  };
}

function writeInbox(dir, seq, type, extra) {
  const name = `${String(seq).padStart(12, '0')}-ev_${seq}.json`;
  fs.writeFileSync(path.join(dir, name), JSON.stringify(envelope(seq, type, extra)));
  return name;
}

function fakeCtx() {
  const calls = { followup: [], flush: 0 };
  const agent = {
    session: { id: 'sess-1' },
    followup(message) { calls.followup.push(message); }
  };
  const ctx = {
    agents: { get: (id) => (id === 'sess-1' ? agent : undefined) },
    sessions: { flush: async () => { calls.flush += 1; return true; } },
    logger: { warn() {}, info() {} },
    on() {}
  };
  return { ctx, calls };
}

test('formatEvent: одна строка с номером, типом, задачей, автором и data', () => {
  const line = formatEvent(envelope(7, 'task.moved', { data: { to: 'c1' } }).event);
  assert.match(line, /^#7 task\.moved HQA-1 — Администратор \| \{"to":"c1"\}$/);
  const msg = formatEvent({ seq: 12, type: 'message.created', actor: { name: 'Разработчик QA' }, subject: { object: 'message', id: 'm1', title: 'Hilow QA' }, data: { text: 'привет' } });
  assert.equal(msg, '#12 message.created «Hilow QA» — Разработчик QA | {"text":"привет"}');
});

test('formatBatch: ограничивает пачку по числу и длине', () => {
  const events = Array.from({ length: 12 }, (_, i) => ({ seq: i + 1, type: 'task.updated' }));
  const batch = formatBatch(events, { maxEvents: 8 });
  assert.equal(batch.delivered, 8);
  assert.equal(batch.text.split('\n').length, 9);
  const tight = formatBatch(events, { maxEvents: 8, maxChars: 120 });
  assert.ok(tight.text.length <= 120);
});

test('deliverPending: followup + flush, файлы уходят в processed, повтор не дублирует', async () => {
  const dir = tempDir();
  const { ctx, calls } = fakeCtx();
  writeInbox(dir, 10, 'task.updated');
  writeInbox(dir, 11, 'message.created');
  const first = await deliverPending(ctx, { dir, sessionId: 'sess-1' });
  assert.deepEqual({ delivered: first.delivered, pending: first.pending }, { delivered: 2, pending: 0 });
  assert.equal(calls.followup.length, 1);
  assert.equal(calls.flush, 1);
  assert.equal(calls.followup[0].role, 'user');
  assert.deepEqual(calls.followup[0].source, { kind: 'plugin:hilow-connector' });
  assert.match(calls.followup[0].content[0].text, /#10 task\.updated[\s\S]*#11 message\.created/);
  assert.equal(fs.readdirSync(path.join(dir, 'processed')).length, 2);
  assert.equal(fs.readdirSync(dir).filter((n) => n.endsWith('.json')).length, 0);
  const second = await deliverPending(ctx, { dir, sessionId: 'sess-1' });
  assert.equal(second.delivered, 0);
  assert.equal(calls.followup.length, 1);
});

test('deliverPending: без открытой сессии файлы ждут и не теряются', async () => {
  const dir = tempDir();
  const { ctx, calls } = fakeCtx();
  writeInbox(dir, 20, 'task.created');
  const waiting = await deliverPending(ctx, { dir, sessionId: 'sess-other' });
  assert.equal(waiting.delivered, 0);
  assert.equal(waiting.pending, 1);
  assert.equal(waiting.reason, 'сессия не открыта в DSH');
  assert.equal(fs.readdirSync(dir).filter((n) => n.endsWith('.json')).length, 1);
  const later = await deliverPending(ctx, { dir, sessionId: 'sess-1' });
  assert.equal(later.delivered, 1);
  assert.equal(calls.followup.length, 1);
});

test('deliverPending: битый json пропускается, остальные доставляются', async () => {
  const dir = tempDir();
  const { ctx, calls } = fakeCtx();
  writeInbox(dir, 30, 'task.updated');
  fs.writeFileSync(path.join(dir, '000000000031-broken.json'), '{not json');
  const result = await deliverPending(ctx, { dir, sessionId: 'sess-1' });
  assert.equal(result.delivered, 1);
  assert.equal(calls.followup.length, 1);
  assert.match(calls.followup[0].content[0].text, /#30 task\.updated/);
});

test('buildMessage: уникальный id и замороженное сообщение', () => {
  const a = buildMessage('x');
  const b = buildMessage('x');
  assert.notEqual(a.id, b.id);
  assert.ok(Object.isFrozen(a));
  assert.ok(Object.isFrozen(a.content[0]));
  assert.equal(a.source.kind, 'plugin:hilow-connector');
});

test('importantOnly: служебные ждут, важное доставляет пачку без дублей', async () => {
  const dir = tempDir();
  const { ctx, calls } = fakeCtx();
  writeInbox(dir, 40, 'task.updated');
  writeInbox(dir, 41, 'task.assignee.changed', { data: { added: [], removed: ['u1'] } });
  assert.equal(isImportantEvent({ type: 'task.updated' }), false);
  assert.equal(isImportantEvent({ type: 'task.assignee.changed', data: { added: ['u1'] } }), true);
  const waiting = await deliverPending(ctx, { dir, sessionId: 'sess-1', importantOnly: true });
  assert.deepEqual({ delivered: waiting.delivered, pending: waiting.pending, reason: waiting.reason }, { delivered: 0, pending: 2, reason: 'только служебные события' });
  writeInbox(dir, 42, 'message.created');
  const delivered = await deliverPending(ctx, { dir, sessionId: 'sess-1', importantOnly: true });
  assert.equal(delivered.delivered, 3);
  assert.equal(calls.followup.length, 1);
  assert.match(calls.followup[0].content[0].text, /#42 message\.created/);
  assert.equal(fs.readdirSync(dir).filter((n) => n.endsWith('.json')).length, 0);
});
