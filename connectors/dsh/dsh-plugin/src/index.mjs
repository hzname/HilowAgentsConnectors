/**
 * @local/dsh-hilow-connector — Cordis-плагин DeepSeek Harness (DSH).
 *
 * Доставка событий HiLow из spool-каталога коннектора (connectors/dsh,
 * adapter.kind = "spool") в сессию агента DSH:
 *   - читает `<dir>/*.json` (envelope: { connectionId, target, deliveredAt, event });
 *   - собирает пачку событий в одно user-сообщение с источником
 *     `plugin:hilow-connector` (producer-owned kind, формат сессии v4);
 *   - будит агента: `agent.followup(message)` + `ctx.sessions.flush(agent.session)`;
 *   - переносит доставленные файлы в `<dir>/processed/`.
 *
 * Агент берётся по id сессии (sessionId = target.id из конфигурации коннектора):
 * `ctx.agents.get(sessionId)`. Пока сессия не открыта в DSH, файлы лежат в inbox
 * и доставляются, когда агент появится.
 *
 * Экспорт: name, inject, apply(ctx, config); для тестов — deliverPending,
 * formatEvent, formatBatch.
 *
 * Лицензия HilowAgentsConnectors License 1.0 (LicenseRef-HAC-1.0).
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readSettings, resolveSessionId } from './settings.mjs';
import { startApiServer } from './server.mjs';

export const name = 'hilow-connector';
export const inject = ['agents', 'sessions'];

export const MAX_EVENTS = 8;
export const MAX_CHARS = 3500;
export const PREFIX = 'СОБЫТИЯ HiLow (коннектор, spool):';

function str(value) {
  return typeof value === 'string' ? value : '';
}

/** Одна строка о событии: `#seq type subject — actor | data`. */
export function formatEvent(event) {
  const e = event && typeof event === 'object' ? event : {};
  const subject = e.subject && typeof e.subject === 'object' ? e.subject : {};
  const actor = e.actor && typeof e.actor === 'object' ? e.actor : {};
  const code = str(subject.code) || str(subject.taskId);
  const label = code || (subject.object === 'message' && str(subject.title) ? `«${subject.title}»` : str(subject.title) || str(subject.id));
  let data = '';
  if (e.data && typeof e.data === 'object' && Object.keys(e.data).length) {
    data = ' | ' + JSON.stringify(e.data);
  }
  return `#${e.seq ?? '?'} ${str(e.type) || 'event'} ${label} — ${str(actor.name) || 'система'}${data}`;
}

/** Текст пачки: не больше maxEvents строк и maxChars символов. */
export function formatBatch(events, { maxEvents = MAX_EVENTS, maxChars = MAX_CHARS, prefix = PREFIX } = {}) {
  const lines = events.slice(0, maxEvents).map(formatEvent);
  let text = prefix + '\n' + lines.join('\n');
  if (text.length > maxChars) text = text.slice(0, Math.max(0, maxChars - 1)) + '…';
  return { text, delivered: Math.min(events.length, maxEvents) };
}

/** Важные события будят агента; служебные копятся до ближайшего важного. */
export function isImportantEvent(event) {
  const type = str(event?.type);
  if (['task.created', 'task.moved', 'task.deleted', 'message.created'].includes(type)) return true;
  if (type === 'task.assignee.changed') return Array.isArray(event?.data?.added) && event.data.added.length > 0;
  return false;
}

/** Сообщение пользовательского вида для followup(); источник — producer-owned. */
export function buildMessage(text) {
  const message = {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'plugin:hilow-connector' }
  };
  return deepFreeze(message);
}

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

function listInbox(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.endsWith('.json') && !n.startsWith('.'))
    .sort();
}

function readEnvelope(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !parsed.event || typeof parsed.event !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

function moveToProcessed(file, processedDir) {
  try {
    fs.mkdirSync(processedDir, { recursive: true });
    const target = path.join(processedDir, path.basename(file));
    try {
      fs.renameSync(file, target);
    } catch {
      fs.copyFileSync(file, target);
      fs.unlinkSync(file);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Один проход: доставить файлы из inbox пачками. Возвращает
 * { delivered, files, pending, dropped }. `delivered` — число файлов,
 * `pending` — файлов в inbox (включая недопоставленные).
 */
export async function deliverPending(ctx, config = {}) {
  const dir = path.resolve(String(config.dir || '.').replace(/^~(?=$|[\\/])/, process.env.HOME || process.env.USERPROFILE || '~'));
  const sessionId = resolveSessionId(ctx, config, config.sessionId);
  const processedDir = path.resolve(config.processedDir || path.join(dir, 'processed'));
  const maxEvents = Number(config.maxEvents) > 0 ? Number(config.maxEvents) : MAX_EVENTS;
  const maxChars = Number(config.maxChars) > 0 ? Number(config.maxChars) : MAX_CHARS;
  const prefix = str(config.prefix) || PREFIX;

  let files = listInbox(dir);
  if (!files.length) return { delivered: 0, files: 0, pending: 0, dropped: 0 };
  if (!sessionId) return { delivered: 0, files: files.length, pending: files.length, dropped: 0, reason: 'нет sessionId' };

  const importantOnly = config.useSettings ? readSettings(config).importantOnly : config.importantOnly === true;
  if (importantOnly) {
    const entries = files
      .map((file) => ({ file, envelope: readEnvelope(path.join(dir, file)) }))
      .filter((item) => item.envelope);
    if (!entries.some((item) => isImportantEvent(item.envelope.event))) {
      return { delivered: 0, files: files.length, pending: files.length, dropped: 0, reason: 'только служебные события' };
    }
    files = [
      ...entries.filter((item) => isImportantEvent(item.envelope.event)),
      ...entries.filter((item) => !isImportantEvent(item.envelope.event))
    ].map((item) => item.file);
  }

  const agent = ctx && ctx.agents && typeof ctx.agents.get === 'function' ? ctx.agents.get(sessionId) : undefined;
  if (!agent || typeof agent.followup !== 'function') {
    return { delivered: 0, files: files.length, pending: files.length, dropped: 0, reason: 'сессия не открыта в DSH' };
  }

  let delivered = 0;
  let dropped = 0;
  for (let i = 0; i < files.length; i += 1) {
    const chunk = files.slice(i, i + maxEvents);
    const envelopes = [];
    for (const file of chunk) {
      const envelope = readEnvelope(path.join(dir, file));
      if (envelope) envelopes.push({ file, envelope });
    }
    if (!envelopes.length) continue;
    const { text } = formatBatch(envelopes.map((item) => item.envelope.event), { maxEvents, maxChars, prefix });
    const message = buildMessage(text);
    try {
      agent.followup(message);
    } catch (error) {
      if (ctx.logger && typeof ctx.logger.warn === 'function') ctx.logger.warn(`[${name}] followup: ${String(error)}`);
      break;
    }
    if (ctx.sessions && typeof ctx.sessions.flush === 'function') {
      try {
        await ctx.sessions.flush(agent.session);
      } catch (error) {
        if (ctx.logger && typeof ctx.logger.warn === 'function') ctx.logger.warn(`[${name}] flush: ${String(error)}`);
      }
    }
    for (const item of envelopes) {
      if (moveToProcessed(path.join(dir, item.file), processedDir)) delivered += 1;
      else dropped += 1;
    }
    i += chunk.length - 1;
  }
  return { delivered, files: files.length, pending: files.length - delivered, dropped };
}

/** Cordis plugin entry point. */
export function apply(ctx, config = {}) {
  const intervalMs = Number(config.intervalMs) > 0 ? Number(config.intervalMs) : 1000;
  let busy = false;
  let lastWarn = 0;
  const api = startApiServer(ctx, config);

  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const result = await deliverPending(ctx, { ...config, useSettings: true });
      if (result.reason && Date.now() - lastWarn > 60000) {
        lastWarn = Date.now();
        if (ctx.logger && typeof ctx.logger.info === 'function') {
          ctx.logger.info(`[${name}] ${result.pending} событий ждут: ${result.reason}`);
        }
      }
    } catch (error) {
      if (ctx.logger && typeof ctx.logger.warn === 'function') ctx.logger.warn(`[${name}] ${String(error)}`);
    } finally {
      busy = false;
    }
  };

  const timer = setInterval(tick, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  const stop = () => clearInterval(timer);
  const dispose = () => { stop(); void api.close(); };
  if (typeof ctx.on === 'function') ctx.on('dispose', dispose);
  else if (typeof ctx.effect === 'function') ctx.effect(() => dispose);
  void tick();
  return dispose;
}

export default { name, inject, apply };
