/* Клиент MCP HiLow по HTTP (Streamable HTTP, без сессий): JSON-RPC поверх POST /mcp.
   Лицензия HilowAgentsConnectors License 1.0 (LicenseRef-HAC-1.0). */

import crypto from 'node:crypto';

export class HilowError extends Error {
  constructor(message, { status = 0, code = '', body = null } = {}) {
    super(message);
    this.name = 'HilowError';
    this.status = status;
    this.code = code;
    this.body = body;
  }

  get cursorExpired() {
    return this.code === 'cursor_expired' || /курсор.*истек|cursor.*expired/i.test(this.message);
  }

  /* Отзыв или утрата прав токена: сервер отвечает HTTP 401/403 либо ошибкой
     инструмента с кодом unauthorized/forbidden (контракт, раздел 4.3, пункт 6). */
  get unauthorized() {
    if (this.status === 401 || this.status === 403) return true;
    return ['unauthorized', 'forbidden', 'token_invalid', 'access_revoked'].includes(this.code);
  }
}

function parseSse(text) {
  const messages = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n');
    if (data) messages.push(data);
  }
  return messages;
}

function parseToolResult(result) {
  if (!result) return null;
  const content = Array.isArray(result.content) ? result.content : [];
  const textPart = content.find((part) => part && part.type === 'text');
  const raw = textPart ? textPart.text : '';
  let data = raw;
  try { data = JSON.parse(raw); } catch { /* не JSON — оставляем строкой */ }
  if (result.isError) {
    const code = (data && typeof data === 'object' && (data.code || data.error?.code)) || 'tool_error';
    const message = (data && typeof data === 'object' && (data.error?.message || data.error || data.message)) || raw || 'Ошибка инструмента';
    throw new HilowError(typeof message === 'string' ? message : JSON.stringify(message), { code, body: data });
  }
  return data;
}

export class HilowMcpClient {
  constructor({ mcpUrl, token, timeoutMs = 45000 }) {
    this.mcpUrl = mcpUrl;
    this.token = token;
    this.timeoutMs = timeoutMs;
    this.nextId = 1;
    this.serverInfo = null;
  }

  async rpc(method, params = {}, { timeoutMs } = {}) {
    const id = this.nextId++;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs || this.timeoutMs);
    try {
      const res = await fetch(this.mcpUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${this.token}`
        },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        signal: controller.signal
      });
      const contentType = String(res.headers.get('content-type') || '');
      const text = await res.text();
      let message = null;
      if (contentType.includes('text/event-stream')) {
        const parts = parseSse(text);
        for (const part of parts) {
          try {
            const parsed = JSON.parse(part);
            if (parsed.id === id || parsed.error) message = parsed;
          } catch { /* пропускаем неразобранные блоки */ }
        }
      } else {
        try { message = JSON.parse(text); } catch { /* ниже разберём как ошибку */ }
      }
      if (!res.ok) {
        const body = message || { error: text.slice(0, 500) };
        throw new HilowError(body.error?.message || body.error || `HTTP ${res.status}`, {
          status: res.status,
          code: body.error?.code || body.code || '',
          body
        });
      }
      if (!message) throw new HilowError('Пустой ответ MCP', { status: res.status });
      if (message.error) {
        throw new HilowError(message.error.message || 'Ошибка JSON-RPC', { code: message.error.code || '', body: message });
      }
      if (method === 'initialize' && message.result) this.serverInfo = message.result.serverInfo || null;
      return message.result;
    } catch (e) {
      if (e.name === 'AbortError') throw new HilowError('Таймаут запроса к MCP', { code: 'timeout' });
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  async initialize() {
    if (this.serverInfo) return this.serverInfo;
    try {
      await this.rpc('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'hilow-connector', version: '0.1.0' }
      });
    } catch {
      /* stateless-сервер может не требовать initialize; ошибку покажет первый tools/call */
    }
    return this.serverInfo;
  }

  async listTools() {
    const result = await this.rpc('tools/list', {});
    return result?.tools || [];
  }

  async callTool(name, args = {}) {
    const result = await this.rpc('tools/call', { name, arguments: args }, {
      timeoutMs: name === 'wait_for_events' ? Math.max(this.timeoutMs, 60000) : this.timeoutMs
    });
    return parseToolResult(result);
  }

  async waitForEvents(cursor, { timeoutSeconds = 20, limit = 100 } = {}) {
    return this.callTool('wait_for_events', { cursor, timeoutSeconds, limit });
  }

  async getSnapshot() {
    return this.callTool('get_snapshot', {});
  }
}

export function argsFingerprint(args) {
  return crypto.createHash('sha256').update(JSON.stringify(args ?? {})).digest('hex');
}
