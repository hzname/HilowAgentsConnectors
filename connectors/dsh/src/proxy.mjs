#!/usr/bin/env node
/* MCP-прокси для харнесса: все вызовы подключения проходят через Gate.
   Транспорт — stdio, по одному JSON-RPC сообщению на строку.
   Лицензия HilowAgentsConnectors License 1.0 (LicenseRef-HAC-1.0). */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { loadConfig } from './config.mjs';
import { Connector } from './connector.mjs';
import { HilowError } from './hilow.mjs';
import { classifyTool } from './gate.mjs';
import { createLogger } from './store.mjs';

const args = process.argv.slice(2);
function option(name, fallback = null) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
}
const configPath = path.resolve(option('config', 'config.json'));
const connectionId = option('connection');
const logger = createLogger('proxy');

if (!connectionId) {
  logger.error('Укажите --connection <id>');
  process.exit(2);
}

const config = loadConfig(configPath);
const connector = new Connector({ config });
const runner = connector.runner(connectionId);

let toolCache = { at: 0, tools: [] };
let configMtime = 0;

/**
 * Перечитывает конфигурацию при изменении файла: Gate, маршрут и окно поручений
 * применяются к новым вызовам без перезапуска прокси. Ошибка в правленом файле
 * не роняет работающий прокси — остаётся прежняя конфигурация.
 */
function refreshConfig() {
  let stat;
  try {
    stat = fs.statSync(configPath);
  } catch {
    return;
  }
  if (stat.mtimeMs === configMtime) return;
  configMtime = stat.mtimeMs;
  let fresh;
  try {
    fresh = loadConfig(configPath);
  } catch (e) {
    logger.warn(`конфигурация не перечитана: ${e.message}`);
    return;
  }
  const freshConnection = fresh.connections.find((item) => item.connectionId === connectionId);
  if (!freshConnection) {
    logger.warn(`в конфигурации больше нет подключения ${connectionId}`);
    return;
  }
  if (freshConnection.mcpUrl !== runner.connection.mcpUrl || freshConnection.token !== runner.connection.token) {
    /* Смена сервера или владельца токена требует отдельного состояния — только перезапуск. */
    logger.warn(`${connectionId}: изменены адрес или токен, нужен перезапуск`);
    return;
  }
  runner.connection.gate = freshConnection.gate;
  runner.connection.target = freshConnection.target;
  runner.connection.autoWindowMinutes = freshConnection.autoWindowMinutes;
  logger.info(`${connectionId}: конфигурация перечитана, Gate ${freshConnection.gate}`);
}

function reply(id, result) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

function replyError(id, code, message, data = undefined) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } }) + '\n');
}

function toolError(message, extra = {}) {
  return { content: [{ type: 'text', text: JSON.stringify({ error: message, ...extra }, null, 2) }], isError: true };
}

async function listTools() {
  if (Date.now() - toolCache.at < 60000 && toolCache.tools.length) return toolCache.tools;
  const tools = await runner.client.listTools();
  toolCache = { at: Date.now(), tools };
  return tools;
}

const STATUS_TOOL = {
  name: 'connector_status',
  description: 'Состояние подключения коннектора: связь, получатель, очередь, последняя ошибка.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false }
};

async function handleCall(id, params) {
  const name = params?.name;
  const callArgs = params?.arguments || {};
  if (!name) return replyError(id, -32602, 'Не задано имя инструмента');
  if (name === 'connector_status') {
    return reply(id, { content: [{ type: 'text', text: JSON.stringify(runner.status(), null, 2) }] });
  }
  try {
    refreshConfig();
    runner.refreshInstructions();
    runner.evaluate(name, callArgs);
  } catch (e) {
    if (e instanceof HilowError && (e.code === 'gate_denied' || e.code === 'gate_ask')) {
      return reply(id, toolError(e.message, { code: e.code, approvalId: e.approvalId || null }));
    }
    return reply(id, toolError(e.message, { code: e.code || 'gate_error' }));
  }
  try {
    const result = await runner.client.rpc('tools/call', { name, arguments: callArgs });
    if (classifyTool(name) !== 'read') {
      const { sendJournalEntry } = await import('./gate.mjs');
      runner.gate.recordSend(sendJournalEntry({ tool: name, args: callArgs, actorId: null }));
    }
    return reply(id, result);
  } catch (e) {
    return reply(id, toolError(e.message, { code: e.code || 'upstream_error', status: e.status || 0 }));
  }
}

async function handle(message) {
  const { id, method, params } = message;
  if (method === 'initialize') {
    return reply(id, {
      protocolVersion: params?.protocolVersion || '2024-11-05',
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'hilow-connector-gate', version: '0.1.0' }
    });
  }
  if (method === 'notifications/initialized') return;
  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') {
    try {
      const tools = await listTools();
      return reply(id, { tools: [STATUS_TOOL, ...tools.map((tool) => ({
        name: tool.name,
        description: tool.description || '',
        inputSchema: tool.inputSchema || { type: 'object', properties: {} }
      }))] });
    } catch (e) {
      return replyError(id, -32603, `Не удалось получить список инструментов: ${e.message}`);
    }
  }
  if (method === 'tools/call') return handleCall(id, params);
  if (id != null) return replyError(id, -32601, `Метод не поддерживается: ${method}`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const text = line.trim();
  if (!text) return;
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    logger.error('неразобранная строка JSON-RPC');
    return;
  }
  handle(message).catch((e) => {
    logger.error(e.message);
    if (message.id != null) replyError(message.id, -32603, e.message);
  });
});
