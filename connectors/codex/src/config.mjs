/* Загрузка и проверка конфигурации коннектора.
   Лицензия HilowAgentsConnectors License 1.0 (LicenseRef-HAC-1.0). */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { defaultCodexSettingsPath, readCodexSettings } from './settings.mjs';

export const GATE_MODES = ['read_only', 'auto', 'full'];
export const TARGET_TYPES = ['session', 'agent', 'orchestrator'];
export const ADAPTER_KINDS = ['spool', 'http', 'codex', 'codex-app-server'];

function fail(message) {
  const error = new Error(message);
  error.code = 'config_error';
  throw error;
}

function resolveToken(ref, configDir) {
  if (!ref || typeof ref !== 'string') fail('У подключения не задан tokenRef');
  if (ref.startsWith('env:')) {
    const name = ref.slice(4);
    const value = process.env[name];
    if (!value) fail(`Переменная окружения ${name} пуста или не задана (tokenRef: ${ref})`);
    return value.trim();
  }
  if (ref.startsWith('file:')) {
    const file = path.resolve(configDir, ref.slice(5));
    let value;
    try {
      value = fs.readFileSync(file, 'utf8');
    } catch (e) {
      fail(`Не читается файл токена ${file}: ${e.message}`);
    }
    if (!value.trim()) fail(`Файл токена ${file} пуст`);
    return value.trim();
  }
  if (ref.startsWith('keyring:')) {
    const key = ref.slice(8);
    try {
      const value = execFileSync('secret-tool', ['lookup', 'service', key], { encoding: 'utf8' }).trim();
      if (!value) fail(`В keyring нет записи ${key}`);
      return value;
    } catch (e) {
      fail(`keyring:${key} недоступен (${e.message}). Используйте env: или file:`);
    }
  }
  if (ref.startsWith('plain:')) {
    process.stderr.write('ПРЕДУПРЕЖДЕНИЕ: токен записан в конфигурации открытым текстом (plain:). Используйте env: или file:.\n');
    return ref.slice(6).trim();
  }
  fail(`Неизвестный вид tokenRef: ${ref}. Поддерживаются env:, file:, keyring:, plain:`);
}

export function loadConfig(configPath) {
  const file = path.resolve(configPath);
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    fail(`Не читается конфигурация ${file}: ${e.message}`);
  }
  const configDir = path.dirname(file);
  const stateDir = path.resolve(configDir, raw.stateDir || './state');
  if (!Array.isArray(raw.connections) || !raw.connections.length) fail('В конфигурации нет ни одного подключения');

  const seen = new Set();
  const connections = raw.connections.map((item, index) => {
    const label = item.connectionId || `#${index + 1}`;
    if (!item.connectionId) fail(`У подключения ${label} не задан connectionId`);
    if (seen.has(item.connectionId)) fail(`connectionId ${label} повторяется`);
    seen.add(item.connectionId);
    if (!item.mcpUrl) fail(`У подключения ${label} не задан mcpUrl`);
    if (!GATE_MODES.includes(item.gate)) fail(`У подключения ${label} недопустимый gate: ${item.gate}`);
    if (!item.target || !TARGET_TYPES.includes(item.target.type) || !item.target.id) {
      fail(`У подключения ${label} недопустимый target (нужны type из ${TARGET_TYPES.join('|')} и id)`);
    }
    const adapterRaw = item.adapter || { kind: 'spool' };
    if (!ADAPTER_KINDS.includes(adapterRaw.kind)) fail(`У подключения ${label} недопустимый adapter.kind: ${adapterRaw.kind}`);
    const adapter = adapterRaw.kind === 'spool'
      ? { kind: 'spool', dir: path.resolve(configDir, adapterRaw.dir || path.join(stateDir, item.connectionId, 'inbox')) }
      : adapterRaw.kind === 'http'
        ? { kind: 'http', url: adapterRaw.url, headers: adapterRaw.headers || {}, timeoutMs: Number(adapterRaw.timeoutMs) || 15000 }
        : adapterRaw.kind === 'codex-app-server'
          ? {
              kind: 'codex-app-server',
              command: String(adapterRaw.command || process.env.CODEX_CLI || 'codex'),
              argsPrefix: Array.isArray(adapterRaw.args) ? adapterRaw.args.map(String) : [],
              home: adapterRaw.home ? path.resolve(configDir, adapterRaw.home) : null,
              timeoutMs: Number(adapterRaw.timeoutMs) || 30000
            }
        : {
            kind: 'codex',
            command: String(adapterRaw.command || process.env.CODEX_CLI || 'codex'),
            argsPrefix: Array.isArray(adapterRaw.args) ? adapterRaw.args.map(String) : [],
            home: adapterRaw.home ? path.resolve(configDir, adapterRaw.home) : null,
            resume: adapterRaw.resume !== false,
            timeoutMs: Number(adapterRaw.timeoutMs) || 30000
          };
    if (adapter.kind === 'http' && !adapter.url) fail(`У подключения ${label} не задан adapter.url`);
    const explicitSettings = item.settingsPath || raw.settingsPath || process.env.HILOW_CODEX_SETTINGS;
    const settingsPath = explicitSettings
      ? path.resolve(configDir, explicitSettings)
      : (item.connectionId === 'codex-main' ? defaultCodexSettingsPath() : null);
    const sharedSettings = readCodexSettings(settingsPath);
    return {
      connectionId: item.connectionId,
      mcpUrl: sharedSettings?.hilowUrl || item.mcpUrl,
      token: resolveToken(item.tokenRef, configDir),
      target: { type: item.target.type, id: String(item.target.id) },
      gate: item.gate,
      enabled: item.enabled !== false,
      adapter,
      poll: {
        timeoutSeconds: Math.min(Math.max(Number(item.poll?.timeoutSeconds) || 20, 1), 25),
        limit: Math.min(Math.max(Number(item.poll?.limit) || 100, 1), 200),
        minIntervalMs: Math.max(Number(item.poll?.minIntervalMs) || 1000, 200),
        backoffMaxMs: Math.max(Number(item.poll?.backoffMaxMs) || 60000, 1000)
      },
      autoWindowMinutes: Math.max(Number(item.autoWindowMinutes) || 120, 1),
      stateDir: path.resolve(stateDir, item.connectionId),
      settingsPath
    };
  });

  return { configPath: file, stateDir, connections };
}

/** Конфигурация без секретов — для статуса и журналов. */
export function redactConfig(config) {
  return {
    stateDir: config.stateDir,
    connections: config.connections.map((item) => ({
      connectionId: item.connectionId,
      mcpUrl: item.mcpUrl,
      target: item.target,
      gate: item.gate,
      enabled: item.enabled,
      adapter: item.adapter.kind === 'spool'
        ? { kind: 'spool', dir: item.adapter.dir }
        : item.adapter.kind === 'http'
          ? { kind: 'http', url: item.adapter.url }
          : item.adapter.kind === 'codex'
            ? { kind: 'codex', command: item.adapter.command, resume: item.adapter.resume }
            : { kind: 'codex-app-server', command: item.adapter.command },
      token: '***'
    }))
  };
}
