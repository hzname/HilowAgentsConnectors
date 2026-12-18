/* Коннектор: подключения, очередь, доставка, восстановление.
   Лицензия HilowAgentsConnectors License 1.0 (LicenseRef-HAC-1.0). */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { ensureDir, readJson, writeJsonAtomic, nowIso, sleep, createLogger } from './store.mjs';
import { HilowMcpClient, HilowError, argsFingerprint } from './hilow.mjs';
import { loadConfig } from './config.mjs';
import { GateStore } from './gate-store.mjs';
import { evaluateGate, instructionFromEvent, markOwnActions, sendJournalEntry, decisionRecord } from './gate.mjs';
import { applyCodexSettings, readCodexSettings } from './settings.mjs';

const execFileAsync = promisify(execFile);

const MAX_DELIVERED = 10000;
const MAX_INSTRUCTIONS = 200;
const MAX_REVISIONS = 5000;

function mtimeOf(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

function emptyState(connectionId, mcpUrl) {
  return {
    connectionId,
    mcpUrl,
    cursor: null,
    queue: [],
    queuedTargets: {},
    delivered: {},
    deliveries: {},
    revisions: {},
    instructions: [],
    gap: null,
    accessRevoked: null,
    lastError: null,
    lastPollAt: null,
    lastDeliveryAt: null,
    recipientAvailable: null,
    snapshotAt: null,
    baselinedAt: null,
    updatedAt: null
  };
}

/** Ключ сущности для сверки revision: объект и его идентификатор из subject. */
function entityKey(event) {
  const subject = event?.subject || {};
  const object = subject.object || String(event?.type || '').split('.')[0] || '';
  const id = subject.id || subject.taskId || subject.chatId || '';
  return id ? `${object}:${id}` : '';
}

export class SpoolAdapter {
  constructor({ dir }) {
    this.kind = 'spool';
    this.dir = dir;
  }

  async available() {
    try {
      ensureDir(this.dir);
      fs.accessSync(this.dir, fs.constants.W_OK);
      return true;
    } catch {
      return false;
    }
  }

  async deliver(envelope) {
    const seq = String(envelope.event.seq ?? 0).padStart(12, '0');
    const name = `${seq}-${envelope.event.eventId}.json`;
    const file = path.join(this.dir, name);
    if (fs.existsSync(file)) return { ok: true, file, duplicate: true };
    writeJsonAtomic(file, envelope);
    return { ok: true, file };
  }
}

export class HttpAdapter {
  constructor({ url, headers = {}, timeoutMs = 15000 }) {
    this.kind = 'http';
    this.url = url;
    this.headers = headers;
    this.timeoutMs = timeoutMs;
  }

  async available() {
    return true;
  }

  async deliver(envelope) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(this.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...this.headers },
        body: JSON.stringify(envelope),
        signal: controller.signal
      });
      if (!res.ok) throw new Error(`получатель ответил HTTP ${res.status}`);
      return { ok: true };
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Текст одного события для очереди Codex. */
export function formatCodexEvent(event) {
  const e = event && typeof event === 'object' ? event : {};
  const subject = e.subject && typeof e.subject === 'object' ? e.subject : {};
  const actor = e.actor && typeof e.actor === 'object' ? e.actor : {};
  const code = subject.code || subject.taskId;
  const label = code || (subject.object === 'message' && subject.title ? `«${subject.title}»` : subject.title || subject.id);
  let data = '';
  if (e.data && typeof e.data === 'object' && Object.keys(e.data).length) data = ' | ' + JSON.stringify(e.data);
  return `СОБЫТИЕ HiLow #${e.seq ?? '?'} ${e.type || 'event'} ${label || ''} — ${actor.name || 'система'}${data}`;
}

/** Доставка в активную/занятую сессию Codex через `codex queue`. */
export class CodexQueueAdapter {
  constructor({ command = 'codex', argsPrefix = [], home = null, resume = true, timeoutMs = 30000 } = {}) {
    this.kind = 'codex';
    this.command = command;
    this.argsPrefix = argsPrefix;
    this.home = home;
    this.resume = resume;
    this.timeoutMs = timeoutMs;
  }

  resolveThread(target) {
    const wanted = target?.id;
    if (wanted && wanted !== 'auto' && wanted !== 'latest') return wanted;
    const home = this.home || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    const index = path.join(home, 'session_index.jsonl');
    try {
      const lines = fs.readFileSync(index, 'utf8').split(/\r?\n/).filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        try {
          const item = JSON.parse(lines[i]);
          if (item?.id) return item.id;
        } catch {
          /* пропускаем повреждённую строку */
        }
      }
    } catch {
      /* индекса нет */
    }
    throw new Error('Не найден thread Codex: укажите target.id или запустите сессию Codex');
  }

  async available() {
    return true;
  }

  async deliver(envelope) {
    const thread = this.resolveThread(envelope.target);
    const message = formatCodexEvent(envelope.event);
    const args = [...this.argsPrefix, 'queue', '--thread', thread, '--message', message];
    if (this.resume) args.push('--resume');
    const env = { ...process.env };
    if (this.home) env.CODEX_HOME = this.home;
    try {
      await execFileAsync(this.command, args, { env, timeout: this.timeoutMs, windowsHide: true });
      return { ok: true, thread };
    } catch (error) {
      const detail = String(error.stderr || error.stdout || error.message || error).trim().slice(0, 500);
      throw new Error(`codex queue не выполнен: ${detail}`);
    }
  }
}

/** Прямая доставка в App Server, владеющий активным ходом потока. */
export class CodexAppServerAdapter {
  constructor({ command = 'codex', argsPrefix = [], home = null, timeoutMs = 30000 } = {}) {
    this.kind = 'codex-app-server';
    this.command = command;
    this.argsPrefix = argsPrefix;
    this.home = home;
    this.timeoutMs = timeoutMs;
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
  }

  async available() {
    return true;
  }

  start() {
    if (this.proc) return;
    const args = this.argsPrefix.length ? this.argsPrefix : ['app-server', '--listen', 'stdio://'];
    const env = { ...process.env };
    if (this.home) env.CODEX_HOME = this.home;
    this.proc = spawn(this.command, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.proc.stdout.on('data', (chunk) => this.onData(String(chunk)));
    this.proc.stderr.on('data', (chunk) => {
      this.lastStderr = String(chunk).trim().slice(0, 500);
    });
    this.proc.on('exit', (code) => {
      const error = new Error(`app-server завершился (${code})${this.lastStderr ? ': ' + this.lastStderr : ''}`);
      error.code = 'direct_route_unavailable';
      for (const waiter of this.pending.values()) waiter.reject(error);
      this.pending.clear();
      this.proc = null;
    });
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
      if (!message.id || !this.pending.has(message.id)) continue;
      const waiter = this.pending.get(message.id);
      this.pending.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.error) {
        const error = new Error(message.error.message || 'ошибка app-server');
        error.code = message.error.code || 'direct_route_unavailable';
        waiter.reject(error);
      } else {
        waiter.resolve(message.result);
      }
    }
  }

  request(method, params) {
    this.start();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const error = new Error(`таймаут app-server: ${method}`);
        error.code = 'direct_route_unavailable';
        reject(error);
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  notify(method) {
    this.start();
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
  }

  async connect() {
    this.start();
    if (!this.initialized) {
      await this.request('initialize', { clientInfo: { name: 'hilow-codex-connector', version: '1' } });
      this.notify('initialized');
      this.initialized = true;
    }
  }

  async deliver(envelope) {
    const threadId = envelope.target?.id;
    if (!threadId || threadId === 'auto' || threadId === 'latest') {
      const error = new Error('Прямая доставка требует точный threadId');
      error.code = 'direct_route_unavailable';
      throw error;
    }
    await this.connect();
    const read = await this.request('thread/read', { threadId, includeTurns: true });
    const thread = read?.thread;
    const active = thread?.status?.type === 'active';
    const turn = (thread?.turns || []).find((item) => item.status === 'inProgress');
    if (!active || !turn?.id) {
      const error = new Error('App Server не владеет активным ходом потока');
      error.code = 'direct_route_unavailable';
      throw error;
    }
    const result = await this.request('turn/steer', {
      threadId,
      expectedTurnId: turn.id,
      clientUserMessageId: envelope.event.eventId,
      input: [{ type: 'text', text: formatCodexEvent(envelope.event) }]
    });
    const after = await this.request('thread/read', { threadId, includeTurns: true });
    if (!JSON.stringify(after?.thread || {}).includes(envelope.event.eventId)) {
      const error = new Error('App Server не подтвердил появление eventId в потоке');
      error.code = 'direct_delivery_unconfirmed';
      throw error;
    }
    return { ok: true, threadId, turnId: result?.turnId || turn.id, route: 'direct', appeared: true };
  }
}

export function createAdapter(connection) {
  if (connection.adapter.kind === 'http') return new HttpAdapter(connection.adapter);
  if (connection.adapter.kind === 'codex') return new CodexQueueAdapter(connection.adapter);
  if (connection.adapter.kind === 'codex-app-server') return new CodexAppServerAdapter(connection.adapter);
  return new SpoolAdapter(connection.adapter);
}

export class ConnectionRunner {
  constructor({ connection, client, adapter, logger = createLogger(), now = () => Date.now() }) {
    this.connection = connection;
    this.client = client;
    this.adapter = adapter;
    this.logger = logger;
    this.now = now;
    this.stateFile = path.join(connection.stateDir, 'state.json');
    this.snapshotFile = path.join(connection.stateDir, 'snapshot.json');
    this.state = readJson(this.stateFile, null) || emptyState(connection.connectionId, connection.mcpUrl);
    this.gate = new GateStore(connection.stateDir);
    /* Состояние старых версий не знает поля — добавляем без миграции файла. */
    this.state.queuedTargets ||= {};
    this.state.accessRevoked ??= null;
    this.state.deliveries ||= {};
    /* Ревизии сущностей: событие старше уже принятого состояния не доставляется. */
    this.state.revisions ||= {};
    if (this.state.mcpUrl !== connection.mcpUrl) {
      this.logger.warn(`${connection.connectionId}: сменился mcpUrl, копия прежнего состояния сохранена`);
      writeJsonAtomic(path.join(connection.stateDir, `state-${Date.now()}.json`), this.state);
      this.state = emptyState(connection.connectionId, connection.mcpUrl);
    }
  }

  save() {
    this.state.updatedAt = nowIso();
    /* Маршрут хранится только для событий, которые ещё в очереди. */
    const queuedIds = new Set(this.state.queue.map((item) => item.eventId));
    for (const key of Object.keys(this.state.queuedTargets)) {
      if (!queuedIds.has(key)) delete this.state.queuedTargets[key];
    }
    if (Object.keys(this.state.delivered).length > MAX_DELIVERED) {
      const entries = Object.entries(this.state.delivered).slice(-MAX_DELIVERED);
      this.state.delivered = Object.fromEntries(entries);
    }
    if (Object.keys(this.state.deliveries).length > MAX_DELIVERED) {
      const entries = Object.entries(this.state.deliveries).slice(-MAX_DELIVERED);
      this.state.deliveries = Object.fromEntries(entries);
    }
    if (this.state.instructions.length > MAX_INSTRUCTIONS) this.state.instructions = this.state.instructions.slice(-MAX_INSTRUCTIONS);
    if (Object.keys(this.state.revisions).length > MAX_REVISIONS) {
      const entries = Object.entries(this.state.revisions).slice(-MAX_REVISIONS);
      this.state.revisions = Object.fromEntries(entries);
    }
    writeJsonAtomic(this.stateFile, this.state);
  }

  /** Запоминает ревизию сущности: события с меньшей ревизией — устаревшие. */
  rememberRevision(event) {
    const key = entityKey(event);
    const revision = Number(event?.revision);
    if (!key || !Number.isFinite(revision)) return;
    this.state.revisions[key] = Math.max(Number(this.state.revisions[key]) || 0, revision);
  }

  /** Первый старт: стартовый курсор из снимка; история не доставляется. */
  async baseline() {
    let snapshot;
    try {
      snapshot = await this.client.getSnapshot();
    } catch (e) {
      if (e instanceof HilowError && e.unauthorized) await this.suspendAccess(e);
      throw e;
    }
    const cursor = Number(snapshot?.cursor) || 0;
    writeJsonAtomic(this.snapshotFile, { at: nowIso(), cursor, snapshot });
    this.state.cursor = cursor;
    this.state.snapshotAt = nowIso();
    this.state.baselinedAt = nowIso();
    this.state.gap = null;
    this.save();
    this.logger.info(`${this.connection.connectionId}: стартовый курсор ${cursor} (история отделена)`);
    return cursor;
  }

  /** Один цикл: получить пакет, сохранить пакет и курсор одной записью, доставить. */
  async pollOnce() {
    if (this.state.cursor == null) await this.baseline();
    /* Отзыв доступа: пока права не подтверждены чтением, очередь не передаётся.
       Ошибка уходит вызывающему, чтобы цикл приёма выдержал паузу, а не опрашивал сервер
       с обычным интервалом. */
    if (this.state.accessRevoked && !(await this.verifyAccess())) {
      throw new HilowError(`Доступ отозван: ${this.state.accessRevoked.message}`, {
        status: this.state.accessRevoked.status || 401,
        code: 'access_revoked'
      });
    }
    let page;
    try {
      page = await this.client.waitForEvents(this.state.cursor, this.connection.poll);
    } catch (e) {
      if (e instanceof HilowError && e.unauthorized) await this.suspendAccess(e);
      throw e;
    }
    this.state.lastPollAt = nowIso();
    const incoming = Array.isArray(page?.events) ? page.events : [];
    const fresh = [];
    for (const event of incoming) {
      if (!event || !event.eventId) continue;
      if (this.state.delivered[event.eventId]) continue;
      if (this.state.queue.some((queued) => queued.eventId === event.eventId)) continue;
      /* Формат события (docs/EVENTS.md): событие с ревизией ниже уже принятой
         не доставляется — у клиента состояние новее. */
      const key = entityKey(event);
      const revision = Number(event.revision);
      if (key && Number.isFinite(revision) && Number(this.state.revisions[key]) > revision) {
        this.logger.warn(`${this.connection.connectionId}: устаревшее событие ${event.eventId} пропущено (revision ${revision} < ${this.state.revisions[key]})`);
        continue;
      }
      fresh.push(event);
    }
    if (fresh.length) {
      const marked = markOwnActions(fresh, this.gate.recentSends(), { now: this.now() });
      for (const event of marked) {
        this.state.queue.push(event);
        /* Маршрут фиксируется на момент приёма: смена получателя не переносит
           накопленную очередь на новый адрес (контракт, раздел 2). */
        this.state.queuedTargets[event.eventId] = { ...this.connection.target };
        this.state.deliveries[event.eventId] ||= {
          eventId: event.eventId,
          seq: event.seq ?? null,
          type: event.type || '',
          subject: event.subject?.code || event.subject?.taskId || event.subject?.title || '',
          target: { ...this.connection.target },
          thread: null,
          queuedAt: null,
          receivedAt: nowIso(),
          stage: 'received',
          attempt: 1,
          sessionAt: null,
          processedAt: null,
          lastError: null
        };
        this.applyInstruction(event);
        this.rememberRevision(event);
      }
      this.state.queue.sort((a, b) => Number(a.seq) - Number(b.seq));
    }
    const next = Number(page?.nextCursor);
    if (Number.isFinite(next) && next > this.state.cursor) this.state.cursor = next;
    else if (fresh.length) this.state.cursor = Math.max(this.state.cursor, ...fresh.map((event) => Number(event.seq) || 0));
    /* Отметка опроса — часть состояния связи (раздел 2 контракта). На простое fresh пуст
       и курсор не двигается, но lastPollAt обязан пережить перезапуск: иначе status
       показывает «ни разу не опрашивал» при живом опросе. */
    this.save();
    await this.deliverAll();
    return fresh.length;
  }

  /** Отзыв доступа: передача останавливается, очередь сохраняется до проверки прав. */
  async suspendAccess(error) {
    const first = !this.state.accessRevoked;
    this.state.accessRevoked = {
      at: nowIso(),
      status: error.status || 0,
      code: error.code || '',
      message: error.message
    };
    this.state.lastError = `доступ отозван: ${error.message}`;
    this.save();
    if (first) {
      const kind = error.status ? `HTTP ${error.status}` : error.code || 'ошибка доступа';
      this.logger.warn(`${this.connection.connectionId}: доступ отозван (${kind}); `
        + `передача остановлена, очередь ${this.state.queue.length}`);
    }
  }

  /** Перед возобновлением права проверяются чтением: снимок доступного состояния. */
  async verifyAccess() {
    if (!this.state.accessRevoked) return true;
    try {
      await this.client.getSnapshot();
    } catch (e) {
      if (e instanceof HilowError && e.unauthorized) return false;
      throw e;
    }
    this.state.accessRevoked = null;
    this.state.lastError = null;
    this.save();
    this.logger.info(`${this.connection.connectionId}: доступ восстановлен, передача продолжается`);
    return true;
  }

  /** Обновить поручения по событию: новое поручение добавляется, правка или удаление снимает прежнее. */
  applyInstruction(event) {
    /* Своё действие не выдаёт себе новое поручение: иначе ответ агента в чате
       разрешал бы следующий ответ, и цикл не останавливался бы. */
    if (event.isOwnAction) return;
    const instruction = instructionFromEvent(event);
    if (!instruction) return;
    if (instruction.kind === 'revoke_message') {
      this.state.instructions = this.state.instructions.filter((item) => !(item.kind === 'chat_message' && item.messageId === instruction.messageId));
      return;
    }
    if (instruction.kind === 'revoke_task') {
      this.state.instructions = this.state.instructions.filter((item) => !(item.kind === 'task' && item.taskId === instruction.taskId));
      return;
    }
    if (instruction.kind === 'revoke_approval') {
      this.state.instructions = this.state.instructions.filter((item) => !(item.kind === 'approval' && item.routeId === instruction.routeId));
      return;
    }
    const existing = this.state.instructions.findIndex((item) => item.eventId === instruction.eventId);
    if (existing >= 0) this.state.instructions[existing] = instruction;
    else this.state.instructions.push(instruction);
  }

  /** Доставка в порядке очереди. Запись из очереди — после подтверждения адаптера. */
  async deliverAll() {
    let changed = false;
    while (this.state.queue.length) {
      const available = await this.adapter.available();
      this.state.recipientAvailable = available;
      if (!available) {
        this.state.lastError = 'получатель недоступен';
        changed = true;
        break;
      }
      const event = this.state.queue[0];
      const envelope = {
        connectionId: this.connection.connectionId,
        target: this.state.queuedTargets[event.eventId] || this.connection.target,
        deliveredAt: nowIso(),
        event
      };
      try {
        const result = await this.adapter.deliver(envelope);
        this.state.deliveries[event.eventId] = {
          eventId: event.eventId,
          seq: event.seq ?? null,
          type: event.type || '',
          subject: event.subject?.code || event.subject?.taskId || event.subject?.title || '',
          target: envelope.target,
          thread: result?.threadId || result?.thread || null,
          turnId: result?.turnId || null,
          queuedAt: nowIso(),
          stage: result?.appeared ? 'appeared' : result?.threadId || result?.thread ? 'queued_codex' : 'queued',
          sessionAt: null,
          processedAt: null,
          lastError: null
        };
      } catch (e) {
        const previous = this.state.deliveries[event.eventId] || {};
        this.state.deliveries[event.eventId] = {
          ...previous,
          eventId: event.eventId,
          seq: event.seq ?? null,
          type: event.type || '',
          subject: event.subject?.code || event.subject?.taskId || event.subject?.title || '',
          target: envelope.target,
          attempts: (previous.attempts || 0) + 1,
          lastAttemptAt: nowIso(),
          lastError: e.message,
          reasonCode: e.code || 'delivery_error',
          reason: e.message,
          retryable: e.code === 'direct_route_unavailable',
          stage: e.code === 'direct_route_unavailable' ? 'route_unavailable' : 'failed'
        };
        this.state.lastError = `доставка ${event.eventId}: ${e.message}`;
        this.state.recipientAvailable = false;
        changed = true;
        break;
      }
      this.state.queue.shift();
      delete this.state.queuedTargets[event.eventId];
      this.state.delivered[event.eventId] = nowIso();
      this.state.lastDeliveryAt = nowIso();
      this.state.lastError = null;
      changed = true;
    }
    if (changed) this.save();
  }

  /** Истёкший курсор: снимок, фиксация пропуска, продолжение с курсора снимка. */
  async recoverExpiredCursor(error) {
    const from = this.state.cursor;
    const snapshot = await this.client.getSnapshot();
    const cursor = Number(snapshot?.cursor) || 0;
    writeJsonAtomic(this.snapshotFile, { at: nowIso(), cursor, snapshot, recoveredFrom: from });
    this.state.cursor = cursor;
    this.state.snapshotAt = nowIso();
    this.state.gap = { from, to: cursor, at: nowIso(), reason: error?.message || 'cursor_expired' };
    this.state.instructions = [];
    const event = {
      eventId: `gap_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      seq: cursor,
      type: 'connector.gap',
      at: nowIso(),
      actor: { id: null, name: 'Коннектор' },
      subject: { object: 'connector', id: this.connection.connectionId },
      data: { from, to: cursor, missed: true, reason: this.state.gap.reason },
      revision: 1
    };
    this.state.queue.push(event);
    this.state.queuedTargets[event.eventId] = { ...this.connection.target };
    this.save();
    this.logger.warn(`${this.connection.connectionId}: курсор истёк (${from} → ${cursor}), состояние восстановлено снимком`);
    await this.deliverAll();
    return cursor;
  }

  async run({ signal = null, once = false } = {}) {
    /* Стартовый снимок делается внутри pollOnce и внутри try: недоступный сервер
       не роняет цикл, а уходит в паузу с нарастанием, как любой другой сбой связи. */
    let backoff = 1000;
    while (!signal?.aborted) {
      try {
        if (!this.connection.enabled) {
          if (once) break;
          await sleep(this.connection.poll.minIntervalMs);
          continue;
        }
        this.refreshSettings();
        await this.pollOnce();
        backoff = 1000;
        if (once) break;
        await sleep(this.connection.poll.minIntervalMs);
      } catch (e) {
        if (e instanceof HilowError && e.cursorExpired) {
          await this.recoverExpiredCursor(e);
          continue;
        }
        this.state.lastError = e.message;
        this.save();
        this.logger.error(`${this.connection.connectionId}: ${e.message}`);
        if (once) throw e;
        await sleep(backoff);
        backoff = Math.min(backoff * 2, this.connection.poll.backoffMaxMs);
      }
    }
  }

  /** Перечитать поручения из файла состояния: прокси и насос — разные процессы. */
  refreshInstructions() {
    const fresh = readJson(this.stateFile, null);
    if (fresh && Array.isArray(fresh.instructions)) this.state.instructions = fresh.instructions;
  }

  /** Перечитать общие настройки Codex без перезапуска: Gate и выбранный thread. */
  refreshSettings() {
    if (!this.connection.settingsPath) return;
    const settings = readCodexSettings(this.connection.settingsPath);
    if (!settings) return;
    if (settings.hilowUrl && settings.hilowUrl !== this.connection.mcpUrl && !this.urlWarned) {
      this.urlWarned = true;
      this.logger.warn(`${this.connection.connectionId}: адрес HiLow изменён в settings.json; нужен перезапуск коннектора/прокси, очередь остаётся на прежнем сервере`);
    }
    applyCodexSettings(this.connection, settings);
  }

  /** Решение Gate с записью в журнал. Бросает gate_denied или gate_ask. */
  evaluate(tool, args = {}) {
    this.refreshSettings();
    this.gate.refresh();
    const decision = evaluateGate({
      mode: this.connection.gate,
      tool,
      args,
      instructions: this.state.instructions,
      approvals: this.gate.data.approvals,
      windowMs: this.connection.autoWindowMinutes * 60 * 1000,
      now: this.now()
    });
    this.gate.recordDecision(decisionRecord({
      connectionId: this.connection.connectionId,
      mode: this.connection.gate,
      tool,
      args,
      decision,
      eventId: decision.basisEventId || null
    }));
    if (decision.result === 'deny') {
      throw new HilowError(`Gate запретил ${tool}: ${decision.reason}`, { code: 'gate_denied' });
    }
    if (decision.result === 'ask') {
      const approval = this.gate.createApproval({
        tool,
        argsFingerprint: argsFingerprint(args),
        reason: decision.reason,
        summary: { subject: args?.chatId || args?.taskId || args?.routeId || null }
      });
      const error = new HilowError(`Gate: нужно подтверждение ${approval.id} — ${decision.reason}`, { code: 'gate_ask' });
      error.approvalId = approval.id;
      throw error;
    }
    return decision;
  }

  async call(tool, args = {}) {
    const decision = this.evaluate(tool, args);
    const result = await this.client.callTool(tool, args);
    if (decision.write) this.gate.recordSend(sendJournalEntry({ tool, args, actorId: this.client.userId || null }));
    return { result, decision };
  }

  approve(id, options) {
    return this.gate.decide(id, 'approved', options);
  }

  deny(id) {
    return this.gate.decide(id, 'denied');
  }

  status() {
    this.refreshSettings();
    return {
      connectionId: this.connection.connectionId,
      enabled: this.connection.enabled,
      mcpUrl: this.connection.mcpUrl,
      target: this.connection.target,
      adapter: this.adapter.kind,
      gate: this.connection.gate,
      cursor: this.state.cursor,
      queue: this.state.queue.length,
      recipientAvailable: this.state.recipientAvailable,
      lastPollAt: this.state.lastPollAt,
      lastDeliveryAt: this.state.lastDeliveryAt,
      lastError: this.state.lastError,
      deliveries: Object.values(this.state.deliveries || {}).slice(-50),
      accessRevoked: this.state.accessRevoked,
      gap: this.state.gap,
      snapshotAt: this.state.snapshotAt,
      pendingApprovals: this.gate.pending().length
    };
  }
}

export class Connector {
  constructor({ config, clientFactory, adapterFactory, logger = createLogger() }) {
    this.config = config;
    this.logger = logger;
    this.configMtime = config.configPath ? mtimeOf(config.configPath) : 0;
    this.clientFactory = clientFactory || ((item) => new HilowMcpClient({ mcpUrl: item.mcpUrl, token: item.token }));
    this.runners = config.connections.map((connection) => new ConnectionRunner({
      connection,
      client: this.clientFactory(connection),
      adapter: (adapterFactory || createAdapter)(connection),
      logger
    }));
  }

  /**
   * Первый старт каждого подключения. Сбой одного подключения не отменяет старт
   * остальных (контракт, раздел 2): ошибка записывается в состояние этого подключения,
   * а его цикл продолжит попытки с паузой.
   */
  async init() {
    const failures = [];
    for (const runner of this.runners) {
      if (runner.state.cursor != null) continue;
      try {
        await runner.baseline();
      } catch (e) {
        runner.state.lastError = e.message;
        runner.save();
        failures.push({ connectionId: runner.connection.connectionId, error: e.message });
        this.logger.error(`${runner.connection.connectionId}: старт не выполнен — ${e.message}; `
          + 'остальные подключения работают, это продолжит попытки');
      }
    }
    return failures;
  }

  /**
   * Перечитывает конфигурацию при изменении файла: маршрут, Gate, окно поручений
   * и адрес сервера применяются к новым событиям без перезапуска.
   */
  reload() {
    if (!this.config.configPath) return null;
    const mtime = mtimeOf(this.config.configPath);
    if (!mtime || mtime === this.configMtime) return null;
    this.configMtime = mtime;
    let fresh;
    try {
      fresh = loadConfig(this.config.configPath);
    } catch (e) {
      this.logger.warn(`конфигурация не перечитана: ${e.message}`);
      return null;
    }
    for (const runner of this.runners) {
      const next = fresh.connections.find((item) => item.connectionId === runner.connection.connectionId);
      if (!next) continue;
      if (next.mcpUrl !== runner.connection.mcpUrl || next.token !== runner.connection.token) {
        /* Смена сервера или владельца токена требует отдельного состояния: не подменяем
           клиент на лету, чтобы очередь одного сервера не ушла на другой. */
        this.logger.warn(`${runner.connection.connectionId}: изменены адрес или токен, нужен перезапуск`);
        continue;
      }
      const targetChanged = next.target.type !== runner.connection.target.type
        || next.target.id !== runner.connection.target.id;
      runner.connection.gate = next.gate;
      runner.connection.target = next.target;
      runner.connection.enabled = next.enabled;
      runner.connection.autoWindowMinutes = next.autoWindowMinutes;
      if (targetChanged) {
        this.logger.info(`${runner.connection.connectionId}: маршрут изменён на ${next.target.type}:${next.target.id}; `
          + `новые события пойдут туда, очередь (${runner.state.queue.length}) сохраняет прежний маршрут`);
      }
    }
    this.logger.info('конфигурация перечитана');
    return fresh;
  }

  async run({ once = false, signal = null } = {}) {
    if (once) this.reload();
    const timer = setInterval(() => {
      try { this.reload(); } catch (e) { this.logger.warn(`перечитывание конфигурации: ${e.message}`); }
    }, 2000);
    timer.unref?.();
    try {
      const active = this.runners;
      /* Ошибка одного подключения остаётся его ошибкой: остальные продолжают работу. */
      const results = await Promise.all(active.map(async (runner) => {
        try {
          if (once && !runner.connection.enabled) return { connectionId: runner.connection.connectionId, ok: true, skipped: true };
          await runner.run({ once, signal });
          return { connectionId: runner.connection.connectionId, ok: true };
        } catch (e) {
          runner.state.lastError = e.message;
          runner.save();
          this.logger.error(`${runner.connection.connectionId}: цикл остановлен — ${e.message}; `
            + 'другие подключения продолжают работу');
          return { connectionId: runner.connection.connectionId, ok: false, error: e.message };
        }
      }));
      this.lastRun = results;
      return results;
    } finally {
      clearInterval(timer);
    }
  }

  status() {
    return this.runners.map((runner) => runner.status());
  }

  runner(connectionId) {
    const runner = this.runners.find((item) => item.connection.connectionId === connectionId);
    if (!runner) throw new Error(`Подключение ${connectionId} не найдено`);
    return runner;
  }

  async call(connectionId, tool, args) {
    return this.runner(connectionId).call(tool, args);
  }

  approve(id, options) {
    for (const runner of this.runners) {
      runner.gate.refresh();
      if (runner.gate.data.approvals.some((item) => item.id === id)) return runner.approve(id, options);
    }
    throw new Error(`Подтверждение ${id} не найдено`);
  }

  deny(id) {
    for (const runner of this.runners) {
      runner.gate.refresh();
      if (runner.gate.data.approvals.some((item) => item.id === id)) return runner.deny(id);
    }
    throw new Error(`Подтверждение ${id} не найдено`);
  }
}

export function defaultStateDir(configPath) {
  return path.resolve(path.dirname(configPath), 'state');
}
