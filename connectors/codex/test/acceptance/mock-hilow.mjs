/* Тестовый HiLow: MCP-сервер для приёмочных сценариев коннектора.
   Повторяет поведение HiLow 0.5.19 в объёме контракта 1.4: журнал с монотонным seq,
   фильтр типов событий на сервере, видимость по чатам и проектам, снимок с курсором,
   явная ошибка истёкшего курсора и права токена на запись.
   Лицензия HilowAgentsConnectors License 1.0 (LicenseRef-HAC-1.0). */

import http from 'node:http';
import crypto from 'node:crypto';

export const DEFAULT_EVENT_TYPES = [
  'message.created', 'message.updated', 'message.deleted',
  'attachment.added', 'attachment.updated',
  'task.created', 'task.updated', 'task.moved', 'task.deleted', 'task.assignee.changed'
];

const TOOL_SCHEMAS = {
  "list_projects": {"type":"object","properties":{}},
  "get_workflow": {"type":"object","properties":{"projectId":{"type":"string"}},"required":["projectId"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "update_workflow": {"type":"object","properties":{"projectId":{"type":"string"},"workflow":{"type":"object","propertyNames":{"type":"string"},"additionalProperties":{}}},"required":["projectId","workflow"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "list_tasks": {"type":"object","properties":{"projectId":{"type":"string"},"boardId":{"type":"string"},"columnId":{"type":"string"},"q":{"type":"string"},"assigneeId":{"description":"ID пользователя или me","type":"string"},"overdue":{"type":"boolean"},"limit":{"type":"integer","minimum":1,"maximum":500},"offset":{"type":"integer","minimum":0,"maximum":9007199254740991},"sort":{"type":"string","enum":["order","deadline","updated","title","priority"]}},"$schema":"http://json-schema.org/draft-07/schema#"},
  "get_task": {"type":"object","properties":{"taskId":{"type":"string"}},"required":["taskId"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "get_task_timeline": {"type":"object","properties":{"taskId":{"type":"string"},"limit":{"type":"integer","minimum":1,"maximum":1000}},"required":["taskId"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "get_project_feed": {"type":"object","properties":{"projectId":{"type":"string"},"type":{"type":"string"},"actorId":{"type":"string"},"taskId":{"type":"string"},"from":{"type":"string"},"to":{"type":"string"},"q":{"type":"string"},"limit":{"type":"integer","minimum":1,"maximum":1000}},"required":["projectId"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "create_task": {"type":"object","properties":{"boardId":{"description":"Нужен, если не указан parentId","type":"string"},"columnId":{"type":"string"},"parentId":{"description":"ID родительской задачи; создаёт подзадачу","type":"string"},"title":{"type":"string","minLength":1},"description":{"type":"string"},"assigneeIds":{"type":"array","items":{"type":"string"}},"deadline":{"description":"ISO-дата","type":"string"}},"required":["title"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "list_subtasks": {"type":"object","properties":{"taskId":{"type":"string"}},"required":["taskId"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "update_task": {"type":"object","properties":{"taskId":{"type":"string"},"title":{"type":"string"},"description":{"type":"string"},"priority":{"type":"string","enum":["low","normal","high","critical"]},"deadline":{"type":["string","null"]},"assigneeIds":{"type":"array","items":{"type":"string"}},"version":{"type":"integer","minimum":-9007199254740991,"maximum":9007199254740991}},"required":["taskId"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "move_task": {"type":"object","properties":{"taskId":{"type":"string"},"columnId":{"type":"string"},"index":{"type":"integer","minimum":0,"maximum":9007199254740991},"comment":{"type":"string"}},"required":["taskId","columnId"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "add_comment": {"type":"object","properties":{"taskId":{"type":"string"},"text":{"type":"string","minLength":1}},"required":["taskId","text"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "get_agent_config": {"type":"object","properties":{}},
  "list_chats": {"type":"object","properties":{}},
  "read_messages": {"type":"object","properties":{"chatId":{"type":"string"},"limit":{"type":"integer","minimum":1,"maximum":200},"before":{"type":"string"}},"required":["chatId"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "send_message": {"type":"object","properties":{"chatId":{"type":"string"},"text":{"type":"string","minLength":1}},"required":["chatId","text"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "create_task_from_message": {"type":"object","properties":{"messageId":{"type":"string"},"boardId":{"type":"string"},"columnId":{"type":"string"},"title":{"type":"string"}},"required":["messageId","boardId"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "wait_for_messages": {"type":"object","properties":{"chatId":{"type":"string"},"since":{"description":"ISO-время последнего известного сообщения","type":"string"},"timeoutSeconds":{"type":"integer","minimum":1,"maximum":25}},"required":["chatId"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "wait_for_events": {"type":"object","properties":{"cursor":{"description":"seq последнего полученного события","type":"integer","minimum":0,"maximum":9007199254740991},"timeoutSeconds":{"type":"integer","minimum":1,"maximum":25},"limit":{"type":"integer","minimum":1,"maximum":200}},"$schema":"http://json-schema.org/draft-07/schema#"},
  "get_snapshot": {"type":"object","properties":{},"$schema":"http://json-schema.org/draft-07/schema#"},
  "list_task_files": {"type":"object","properties":{"taskId":{"type":"string"}},"required":["taskId"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "upload_task_file": {"type":"object","properties":{"taskId":{"type":"string"},"name":{"type":"string"},"contentBase64":{"type":"string"},"type":{"type":"string"},"comment":{"type":"string"},"rootId":{"description":"ID любого файла той же версии, чтобы получить новую версию","type":"string"}},"required":["taskId","name","contentBase64"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "file_versions": {"type":"object","properties":{"fileId":{"type":"string"}},"required":["fileId"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "mark_file_final": {"type":"object","properties":{"fileId":{"type":"string"}},"required":["fileId"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "restore_file_version": {"type":"object","properties":{"fileId":{"type":"string"}},"required":["fileId"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "list_project_fields": {"type":"object","properties":{"projectId":{"type":"string"}},"required":["projectId"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "set_task_fields": {"type":"object","properties":{"taskId":{"type":"string"},"fields":{"type":"object","propertyNames":{"type":"string"},"additionalProperties":{"type":["string","number","boolean","null"]}}},"required":["taskId","fields"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "set_task_links": {"type":"object","properties":{"taskId":{"type":"string"},"links":{"type":"array","items":{"type":"object","properties":{"type":{"type":"string","enum":["relates","duplicates","replaces","appendix","version_of"]},"taskId":{"type":"string"}},"required":["type","taskId"]}}},"required":["taskId","links"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "request_approval": {"type":"object","properties":{"taskId":{"type":"string"},"comment":{"type":"string"},"routeId":{"type":"string"}},"required":["taskId"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "decide_approval": {"type":"object","properties":{"taskId":{"type":"string"},"decision":{"type":"string","enum":["approved","rejected"]},"comment":{"type":"string"}},"required":["taskId","decision"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "list_approval_routes": {"type":"object","properties":{"projectId":{"type":"string"}},"required":["projectId"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "create_project_field": {"type":"object","properties":{"projectId":{"type":"string"},"name":{"type":"string","minLength":1},"type":{"type":"string","enum":["text","number","date","bool","select","user"]},"options":{"description":"Значения для типа select","type":"array","items":{"type":"string"}},"required":{"type":"boolean"},"requiredFor":{"description":"ID колонок, где поле обязательно","type":"array","items":{"type":"string"}}},"required":["projectId","name","type"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "list_automations": {"type":"object","properties":{"projectId":{"type":"string"}},"required":["projectId"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "create_automation": {"type":"object","properties":{"projectId":{"type":"string"},"name":{"type":"string","minLength":1},"event":{"type":"string","enum":["task.created","task.moved","task.closed","task.field_changed","approval.decided"]},"conditions":{"type":"object","propertyNames":{"type":"string"},"additionalProperties":{}},"actions":{"minItems":1,"type":"array","items":{"type":"object","properties":{"type":{"type":"string"}},"required":["type"],"additionalProperties":{}}},"enabled":{"type":"boolean"}},"required":["projectId","name","event","actions"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "get_notification_rules": {"type":"object","properties":{"projectId":{"type":"string"}},"required":["projectId"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "set_notification_rules": {"type":"object","properties":{"projectId":{"type":"string"},"rules":{"type":"array","items":{"type":"object","properties":{"event":{"type":"string"},"channels":{"type":"array","items":{"type":"string","enum":["inapp","email","telegram"]}}},"required":["event","channels"]}}},"required":["projectId","rules"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "create_approval_route": {"type":"object","properties":{"projectId":{"type":"string"},"name":{"type":"string","minLength":1},"steps":{"minItems":1,"type":"array","items":{"type":"object","properties":{"title":{"type":"string"},"role":{"type":"string","enum":["manager","employee","observer"]},"userId":{"type":"string"},"dueHours":{"type":"integer","minimum":1,"maximum":720},"group":{"type":"integer","minimum":0,"maximum":9007199254740991}}}}},"required":["projectId","name","steps"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "import_tasks": {"type":"object","properties":{"boardId":{"type":"string"},"rows":{"minItems":1,"maxItems":2000,"type":"array","items":{"type":"object","propertyNames":{"type":"string"},"additionalProperties":{}}}},"required":["boardId","rows"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "create_project": {"type":"object","properties":{"name":{"type":"string","minLength":2},"prefix":{"description":"Префикс номеров задач, до 4 символов","type":"string","maxLength":4},"description":{"type":"string"},"color":{"type":"string","pattern":"^#[0-9a-fA-F]{6}$"}},"required":["name"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "create_board": {"type":"object","properties":{"projectId":{"type":"string"},"name":{"type":"string","minLength":1}},"required":["projectId","name"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "create_column": {"type":"object","properties":{"boardId":{"type":"string"},"name":{"type":"string","minLength":1}},"required":["boardId","name"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "search": {"type":"object","properties":{"query":{"type":"string","minLength":2}},"required":["query"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "list_inbox": {"type":"object","properties":{},"$schema":"http://json-schema.org/draft-07/schema#"},
  "log_time": {"type":"object","properties":{"taskId":{"type":"string"},"minutes":{"type":"integer","minimum":1,"maximum":1440},"comment":{"type":"string"}},"required":["taskId","minutes"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "start_timer": {"type":"object","properties":{"taskId":{"type":"string"}},"required":["taskId"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "stop_timer": {"type":"object","properties":{"taskId":{"type":"string"}},"required":["taskId"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "get_task_time": {"type":"object","properties":{"taskId":{"type":"string"}},"required":["taskId"],"$schema":"http://json-schema.org/draft-07/schema#"},
  "project_report": {"type":"object","properties":{"projectId":{"type":"string"}},"required":["projectId"],"$schema":"http://json-schema.org/draft-07/schema#"}
};

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function toolText(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] };
}

function toolError(payload) {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: true };
}

/**
 * Поднимает тестовый HiLow на свободном порту.
 * users — карта token → { id, name, eventTypes, write, chats, projects }.
 */
export async function startMockHilow({ users, projects, tasks, chats, retainFrom = 0 } = {}) {
  const state = {
    seq: 0,
    events: [],
    oldestSeq: null,
    projects: projects || [
      { id: 'p1', name: 'Проект один', prefix: 'P1' },
      { id: 'p2', name: 'Проект два', prefix: 'P2' }
    ],
    tasks: tasks || [
      { id: 't1', code: 'P1-1', title: 'Задача один', projectId: 'p1', columnId: 'todo', assigneeIds: ['u1'], deadline: null, updatedAt: new Date().toISOString() },
      { id: 't2', code: 'P2-1', title: 'Задача два', projectId: 'p2', columnId: 'todo', assigneeIds: ['u2'], deadline: null, updatedAt: new Date().toISOString() }
    ],
    chats: chats || [
      { id: 'c1', title: 'Чат один', kind: 'project', memberIds: ['u1', 'u3', 'u5'] },
      { id: 'c2', title: 'Чат два', kind: 'project', memberIds: ['u1', 'u2', 'u4', 'u5'] }
    ],
    messages: {},
    calls: [],
    revoked: new Set(),
    users: users || {
      tok_anna: { id: 'u1', name: 'Анна', eventTypes: DEFAULT_EVENT_TYPES, write: true, chats: ['c1', 'c2'], projects: ['p1', 'p2'] },
      tok_boris: { id: 'u2', name: 'Борис', eventTypes: DEFAULT_EVENT_TYPES, write: true, chats: ['c2'], projects: ['p2'] },
      tok_reader: { id: 'u3', name: 'Читатель', eventTypes: DEFAULT_EVENT_TYPES, write: false, chats: ['c1'], projects: ['p1'] },
      tok_msgs: { id: 'u4', name: 'Только сообщения', eventTypes: ['message.created'], write: true, chats: ['c1', 'c2'], projects: ['p1', 'p2'] },
      tok_self: { id: 'u5', name: 'Общее имя', eventTypes: DEFAULT_EVENT_TYPES, write: true, chats: ['c1', 'c2'], projects: ['p1', 'p2'] }
    }
  };
  if (retainFrom) state.oldestSeq = retainFrom;

  function visibleTo(user, event) {
    if (!user.eventTypes.includes(event.type)) return false;
    const subject = event.subject || {};
    if (subject.chatId) return user.chats.includes(subject.chatId);
    if (subject.projectId) return user.projects.includes(subject.projectId);
    if (subject.taskId) {
      const task = state.tasks.find((item) => item.id === subject.taskId);
      return task ? user.projects.includes(task.projectId) : true;
    }
    return false;
  }

  function emit({ type, subject = {}, data = {}, actor = null, revision = 1, eventId = null }) {
    state.seq += 1;
    const event = {
      eventId: eventId || `ev_${state.seq}_${crypto.randomBytes(3).toString('hex')}`,
      seq: state.seq,
      type,
      at: new Date().toISOString(),
      actor: actor || { id: 'u1', name: 'Анна' },
      subject,
      data,
      revision
    };
    state.events.push(event);
    return event;
  }

  function prune(belowSeq) {
    state.oldestSeq = belowSeq;
  }

  function snapshotFor(user) {
    const projectIds = new Set(user.projects);
    const projects = state.projects.filter((item) => projectIds.has(item.id));
    const tasks = state.tasks.filter((item) => projectIds.has(item.projectId));
    const chats = state.chats.filter((item) => user.chats.includes(item.id));
    const messages = {};
    for (const chat of chats) {
      messages[chat.id] = (state.messages[chat.id] || []).slice(-50);
    }
    return { projects, tasks, chats, messages, cursor: state.seq, at: new Date().toISOString() };
  }

  async function callTool(name, args, user) {
    state.calls.push({ user: user.id, tool: name, args, at: new Date().toISOString() });
    if (name === 'wait_for_events') {
      const from = Number(args?.cursor) || 0;
      const limit = Math.min(Math.max(Number(args?.limit) || 100, 1), 200);
      if (from > 0 && state.oldestSeq && from < state.oldestSeq - 1) {
        return toolError({ error: { code: 'cursor_expired', message: `Курсор истёк: события до ${state.oldestSeq - 1} удалены` }, oldestSeq: state.oldestSeq, nextSeq: state.seq + 1 });
      }
      const deadline = Date.now() + Math.min(Number(args?.timeoutSeconds) || 1, 2) * 1000;
      for (;;) {
        const all = state.events.filter((event) => event.seq > from && visibleTo(user, event));
        if (all.length) {
          const events = all.slice(0, limit);
          return toolText({ events, nextCursor: events.at(-1).seq, hasMore: all.length > events.length });
        }
        if (Date.now() >= deadline) return toolText({ events: [], nextCursor: from, hasMore: false });
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    if (name === 'get_snapshot') return toolText(snapshotFor(user));
    if (name === 'list_projects') return toolText({ projects: state.projects.filter((item) => user.projects.includes(item.id)) });
    if (name === 'list_tasks') {
      const tasks = state.tasks.filter((item) => user.projects.includes(item.projectId) && (!args?.projectId || item.projectId === args.projectId));
      return toolText({ tasks });
    }
    if (name === 'get_task') {
      const task = state.tasks.find((item) => item.id === args?.taskId);
      if (!task || !user.projects.includes(task.projectId)) return toolError({ error: { code: 'not_found', message: 'Задача не найдена' } });
      return toolText({ task });
    }
    if (['send_message', 'add_comment', 'update_task', 'create_task', 'decide_approval'].includes(name)) {
      if (!user.write) return toolError({ error: { code: 'forbidden', message: 'Недостаточно прав на изменение' } });
      if (name === 'send_message') {
        if (!user.chats.includes(args?.chatId)) return toolError({ error: { code: 'forbidden', message: 'Нет доступа к чату' } });
        const message = { id: `m_${Date.now()}_${state.seq}`, userId: user.id, text: String(args?.text || ''), createdAt: new Date().toISOString() };
        (state.messages[args.chatId] ||= []).push(message);
        emit({ type: 'message.created', subject: { object: 'message', id: message.id, chatId: args.chatId }, data: { text: message.text }, actor: { id: user.id, name: user.name } });
        return toolText({ message });
      }
      if (name === 'add_comment') {
        const task = state.tasks.find((item) => item.id === args?.taskId);
        if (!task) return toolError({ error: { code: 'not_found', message: 'Задача не найдена' } });
        const message = { id: `m_${Date.now()}_${state.seq}`, userId: user.id, text: String(args?.text || ''), createdAt: new Date().toISOString() };
        task.revision = (task.revision || 1) + 1;
        emit({ type: 'message.created', subject: { object: 'message', id: message.id, taskId: task.id, chatId: 'c1' }, data: { text: message.text }, actor: { id: user.id, name: user.name } });
        return toolText({ comment: message });
      }
      if (name === 'update_task') {
        const task = state.tasks.find((item) => item.id === args?.taskId);
        if (!task) return toolError({ error: { code: 'not_found', message: 'Задача не найдена' } });
        task.revision = (task.revision || 1) + 1;
        if (args?.title) task.title = args.title;
        task.updatedAt = new Date().toISOString();
        emit({ type: 'task.updated', subject: { object: 'task', id: task.id, projectId: task.projectId, taskId: task.id }, data: { title: task.title }, actor: { id: user.id, name: user.name }, revision: task.revision });
        return toolText({ task });
      }
      if (name === 'create_task') {
        const task = { id: `t_${Date.now()}`, code: 'NEW-1', title: String(args?.title || ''), projectId: args?.projectId || 'p1', columnId: 'todo', assigneeIds: [], deadline: null, updatedAt: new Date().toISOString() };
        state.tasks.push(task);
        emit({ type: 'task.created', subject: { object: 'task', id: task.id, projectId: task.projectId, taskId: task.id }, data: { title: task.title }, actor: { id: user.id, name: user.name } });
        return toolText({ task });
      }
      return toolText({ decided: true, routeId: args?.routeId, decision: args?.decision });
    }
    return toolError({ error: { code: 'unknown_tool', message: `Неизвестный инструмент ${name}` } });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname.startsWith('/api/projects/') && url.pathname.endsWith('/feed')) {
        const projectId = url.pathname.split('/')[3];
        const q = (url.searchParams.get('q') || '').toLowerCase();
        const events = state.events.filter((event) => (event.subject?.projectId === projectId || state.tasks.some((task) => task.id === event.subject?.taskId && task.projectId === projectId))
          && (!q || JSON.stringify(event).toLowerCase().includes(q)));
        return json(res, 200, { events });
      }
      if (req.method === 'GET' && url.pathname === '/control/events') {
        const after = Number(url.searchParams.get('after')) || 0;
        return json(res, 200, { events: state.events.filter((event) => event.seq > after), cursor: state.seq });
      }
      if (req.method !== 'POST' || url.pathname !== '/mcp') return json(res, 404, { error: 'not found' });
      const raw = await readBody(req);
      let message;
      try { message = JSON.parse(raw); } catch { return json(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' } }); }
      const id = message.id;
      if (message.method === 'initialize') {
        return json(res, 200, { jsonrpc: '2.0', id, result: { protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'hilow', version: '0.5.54' } } });
      }
      if (message.method === 'ping') return json(res, 200, { jsonrpc: '2.0', id, result: {} });
      if (message.method === 'tools/list') {
        const tools = Object.entries(TOOL_SCHEMAS).map(([name, inputSchema]) => ({ name, description: name, inputSchema }));
        return json(res, 200, { jsonrpc: '2.0', id, result: { tools } });
      }
      if (message.method === 'tools/call') {
        const header = String(req.headers.authorization || '');
        const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
        const user = state.users[token];
        if (!user) return json(res, 200, { jsonrpc: '2.0', id, result: toolError({ error: { code: 'unauthorized', message: 'Требуется вход' } }) });
        if (state.revoked.has(token)) return json(res, 401, { error: 'Токен отозван', code: 'unauthorized' });
        const result = await callTool(message.params?.name, message.params?.arguments || {}, user);
        return json(res, 200, { jsonrpc: '2.0', id, result });
      }
      return json(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: `Метод не поддерживается: ${message.method}` } });
    } catch (error) {
      return json(res, 500, { error: error.message });
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    httpUrl: `http://127.0.0.1:${port}`,
    state,
    emit,
    prune,
    revoke: (token) => state.revoked.add(token),
    restore: (token) => state.revoked.delete(token),
    calls: state.calls,
    snapshotFor,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}
