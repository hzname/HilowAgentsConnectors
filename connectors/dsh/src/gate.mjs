/* Gate: классификация инструментов и решение о записи.
   Лицензия HilowAgentsConnectors License 1.0 (LicenseRef-HAC-1.0). */

import { sha256 } from './store.mjs';
import { argsFingerprint } from './hilow.mjs';

const READ_PREFIXES = ['list_', 'get_', 'search_', 'read_', 'wait_', 'find_', 'export_', 'connector_status'];
/* Инструменты чтения, не попадающие под префиксы списков: без явного перечисления они
   считались неизвестными — в read_only блокировались, хотя это чтение. */
const READ_TOOLS = new Set(['search', 'project_report', 'file_versions']);
const WRITE_PREFIXES = ['create_', 'update_', 'delete_', 'move_', 'send_', 'upload_', 'add_', 'remove_',
  'set_', 'rename_', 'reorder_', 'assign_', 'archive_', 'restore_', 'copy_', 'import_', 'start_',
  'stop_', 'log_', 'merge_', 'change_', 'decide_', 'request_', 'mark_', 'file_', 'recreate_', 'purge_'];

/** read | write | unknown. Незнакомый инструмент не считается чтением. */
export function classifyTool(name) {
  const tool = String(name || '');
  if (READ_TOOLS.has(tool)) return 'read';
  if (READ_PREFIXES.some((prefix) => tool === prefix || tool.startsWith(prefix))) return 'read';
  if (WRITE_PREFIXES.some((prefix) => tool.startsWith(prefix))) return 'write';
  return 'unknown';
}

/** Инструкция из доставленного события: что и в каких границах разрешено. */
export function instructionFromEvent(event) {
  if (!event || !event.type) return null;
  const subject = event.subject || {};
  const base = {
    eventId: event.eventId,
    seq: event.seq,
    at: event.at,
    type: event.type,
    actorId: event.actor?.id || null,
    actorName: event.actor?.name || ''
  };
  /* Сообщение в обычном чате приходит с chatId, сообщение в чате задачи — без chatId,
     с taskId (проверено на журнале HiLow 0.5.19). Оба случая дают поручение ответить
     в том же месте: сообщением в чат или комментарием к задаче. */
  if (event.type === 'message.created' && (subject.chatId || subject.taskId)) {
    return { ...base, kind: 'chat_message', chatId: subject.chatId || null, taskId: subject.taskId || null, messageId: subject.id || null };
  }
  /* Назначение задачи в матрице событий — task.assignee.changed (docs/EVENTS.md,
     объект task.assignee); имя task.assigned осталось от ранних серверов и
     поддерживается как совместимый вариант. Поручение даёт добавление исполнителя:
     событие только с removed[] прав на задачу не выдаёт. */
  const assigneeAdded = event.type !== 'task.assignee.changed'
    || !Array.isArray(event.data?.added)
    || event.data.added.length > 0;
  if ((event.type === 'task.created' || event.type === 'task.assigned' || event.type === 'task.assignee.changed') && subject.taskId && assigneeAdded) {
    return { ...base, kind: 'task', taskId: subject.taskId, chatId: subject.chatId || null };
  }
  if (event.type === 'approval.requested' && (subject.routeId || subject.id)) {
    return { ...base, kind: 'approval', routeId: subject.routeId || subject.id, taskId: subject.taskId || null };
  }
  /* Отзыв поручений: правка или удаление исходного сообщения, задачи или решения
     снимает выданное ранее разрешение. Новая редакция поручения требует новой проверки. */
  if ((event.type === 'message.updated' || event.type === 'message.deleted') && subject.id) {
    return { ...base, kind: 'revoke_message', messageId: subject.id };
  }
  if ((event.type === 'task.updated' || event.type === 'task.deleted') && subject.taskId) {
    return { ...base, kind: 'revoke_task', taskId: subject.taskId };
  }
  if ((event.type === 'approval.decided' || event.type === 'approval.cancelled') && (subject.routeId || subject.id)) {
    return { ...base, kind: 'revoke_approval', routeId: subject.routeId || subject.id };
  }
  return null;
}

function instructionMatches(tool, args, instruction, windowMs, now) {
  if (!instruction) return false;
  if (now - Date.parse(instruction.at) > windowMs) return false;
  if (instruction.kind === 'chat_message') {
    if (tool === 'send_message') return Boolean(instruction.chatId) && args.chatId === instruction.chatId;
    /* Ответ в чате задачи — комментарий к этой задаче. Правка и закрытие задачи
       из сообщения не следуют: для них контракт (раздел 3) требует отдельного основания. */
    if (tool === 'add_comment') return Boolean(instruction.taskId) && args.taskId === instruction.taskId;
    if (tool === 'create_task_from_message') return args.messageId === instruction.messageId || args.messageId === instruction.eventId;
    return false;
  }
  if (instruction.kind === 'task') {
    if (!instruction.taskId || args.taskId !== instruction.taskId) return false;
    return ['add_comment', 'update_task', 'set_task_fields', 'move_task', 'upload_task_file', 'log_time', 'start_timer', 'stop_timer', 'create_check_list', 'update_check_list_item', 'delete_check_list_item'].includes(tool);
  }
  if (instruction.kind === 'approval') {
    if (tool !== 'decide_approval' && tool !== 'request_approval') return false;
    return !args.routeId || args.routeId === instruction.routeId;
  }
  return false;
}

/**
 * Решение Gate.
 * approvals — список {id, tool, argsFingerprint, status, until, decisionId}.
 * Возвращает {result: 'allow'|'deny'|'ask', reason, basisEventId?, approvalId?, write}.
 */
export function evaluateGate({ mode, tool, args = {}, instructions = [], approvals = [], windowMs = 2 * 3600 * 1000, now = Date.now() }) {
  const kind = classifyTool(tool);
  const write = kind !== 'read';
  if (mode === 'full') return { result: 'allow', reason: 'full: разрешено всё в пределах прав токена', write };
  if (kind === 'read') return { result: 'allow', reason: 'чтение', write: false };
  if (mode === 'read_only') return { result: 'deny', reason: 'read_only: запись запрещена', write: true };
  if (kind === 'unknown') {
    return { result: 'ask', reason: 'auto: неизвестный инструмент требует подтверждения', write: true };
  }
  const fingerprint = argsFingerprint(args);
  const approved = approvals.find((item) => item.status === 'approved'
    && item.tool === tool
    && item.argsFingerprint === fingerprint
    && (!item.until || Date.parse(item.until) > now));
  if (approved) return { result: 'allow', reason: `подтверждение ${approved.id}`, approvalId: approved.id, write: true };
  const basis = instructions.find((instruction) => instructionMatches(tool, args, instruction, windowMs, now));
  if (basis) return { result: 'allow', reason: `поручение ${basis.eventId} (${basis.type})`, basisEventId: basis.eventId, write: true };
  return { result: 'ask', reason: 'auto: нет поручения, покрывающего действие', write: true };
}

/** Пометка собственных действий по журналу отправок. Оценка, а не серверная гарантия.
    Ответы в чате задачи приходят без chatId, с taskId (журнал 0.5.19): их сопоставляем
    с отправками add_comment, иначе собственный комментарий агента выдавал бы себе
    следующее поручение и цикл не останавливался (решение 14). */
export function markOwnActions(events, sends, { windowMs = 5 * 60 * 1000, now = Date.now() } = {}) {
  return events.map((event) => {
    if (event.type !== 'message.created') return event;
    const subject = event.subject || {};
    const textHash = sha256(event.data?.text || '');
    const match = sends.find((send) => Math.abs(now - Date.parse(send.at)) <= windowMs
      && send.textHash === textHash
      && (subject.chatId
        ? send.tool === 'send_message' && send.chatId === subject.chatId
        : send.tool === 'add_comment' && Boolean(subject.taskId) && send.taskId === subject.taskId));
    return match ? { ...event, isOwnAction: true } : event;
  });
}

export function sendJournalEntry({ tool, args, actorId, at = new Date().toISOString() }) {
  return {
    at,
    tool,
    actorId: actorId || null,
    chatId: args?.chatId || null,
    taskId: args?.taskId || null,
    argsFingerprint: argsFingerprint(args),
    textHash: args?.text ? sha256(args.text) : null
  };
}

export function decisionRecord({ connectionId, mode, tool, args, decision, eventId = null, at = new Date().toISOString() }) {
  const subject = {};
  for (const key of ['chatId', 'taskId', 'routeId', 'messageId']) {
    if (args?.[key]) subject[key] = args[key];
  }
  return {
    at,
    connectionId,
    eventId,
    command: tool,
    tool,
    subject,
    mode,
    result: decision.result,
    reason: decision.reason,
    argsFingerprint: argsFingerprint(args)
  };
}
