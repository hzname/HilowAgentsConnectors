/* Единый файл настроек DSH-коннектора: сессия доставки и уровень Gate. */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const GATE_LEVELS = ['read_only', 'auto', 'full'];
export const DEFAULT_HILOW_URL = 'https://hilow24.ru/mcp';
export const DEFAULT_SETTINGS = { sessionId: 'auto', gate: 'read_only', hilowUrl: DEFAULT_HILOW_URL, importantOnly: true };

export function defaultSettingsPath() {
  return process.env.HILOW_DSH_SETTINGS
    || path.join(os.homedir(), '.dsh', 'hilow-connector', 'settings.json');
}

export function settingsFile(config = {}) {
  return path.resolve(String(config.settingsPath || defaultSettingsPath()));
}

export function normalizeSettings(value, base = DEFAULT_SETTINGS) {
  const input = value && typeof value === 'object' ? value : {};
  const sessionId = input.sessionId === 'auto' || /^session-[0-9a-f-]{36}$/.test(String(input.sessionId || ''))
    ? String(input.sessionId)
    : base.sessionId;
  const gate = GATE_LEVELS.includes(input.gate) ? input.gate : base.gate;
  const requestedUrl = typeof input.hilowUrl === 'string' ? input.hilowUrl.trim() : '';
  const hilowUrl = /^https?:\/\/\S+$/.test(requestedUrl) ? requestedUrl : (base.hilowUrl || DEFAULT_HILOW_URL);
  const importantOnly = typeof input.importantOnly === 'boolean' ? input.importantOnly : base.importantOnly;
  return { sessionId, gate, hilowUrl, importantOnly };
}

function connectorConnection(config = {}) {
  const candidates = [
    config.connectorConfigPath,
    process.env.HILOW_CONNECTOR_CONFIG,
    path.join(os.homedir(), '.dsh-connector', 'config.json')
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.resolve(String(candidate)), 'utf8'));
      const connection = (parsed.connections || []).find((item) => item.connectionId === 'dsh-main') || (parsed.connections || [])[0];
      return connection || null;
    } catch {
      /* файла нет или он не читается */
    }
  }
  return null;
}

export function readSettings(config = {}) {
  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(settingsFile(config), 'utf8'));
  } catch {
    /* файла еще нет — используем значения по умолчанию */
  }
  const connection = connectorConnection(config);
  const base = normalizeSettings({
    ...(config.initialSettings || {}),
    gate: config.initialSettings?.gate || (GATE_LEVELS.includes(connection?.gate) ? connection.gate : null) || DEFAULT_SETTINGS.gate,
    hilowUrl: config.initialSettings?.hilowUrl || connection?.mcpUrl || DEFAULT_SETTINGS.hilowUrl
  });
  return normalizeSettings(parsed, base);
}

export function writeSettings(config = {}, patch = {}) {
  const file = settingsFile(config);
  const next = normalizeSettings({ ...readSettings(config), ...patch }, readSettings(config));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', 'utf8');
  try {
    fs.renameSync(temp, file);
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch { /* ignore */ }
    throw error;
  }
  return next;
}

function leveldbDir() {
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  return path.join(appData, '@deepseek-ai', 'dsh-desktop', 'Local Storage', 'leveldb');
}

/** Последняя открытая сессия DSH из localStorage desktop-клиента. */
export function currentSession() {
  let names;
  try {
    names = fs.readdirSync(leveldbDir()).filter((name) => /\.(log|ldb)$/.test(name));
  } catch {
    return null;
  }
  const files = names
    .map((name) => {
      const file = path.join(leveldbDir(), name);
      let at = 0;
      try { at = fs.statSync(file).mtimeMs; } catch { /* ignore */ }
      return { file, at };
    })
    .sort((a, b) => b.at - a.at);
  for (const { file } of files) {
    let text;
    try {
      text = fs.readFileSync(file).toString('latin1');
    } catch {
      continue;
    }
    const index = text.lastIndexOf('dsh.sessions.current');
    if (index < 0) continue;
    const match = text.slice(index, index + 400).match(/session-[0-9a-f-]{36}/);
    if (match) return match[0];
  }
  return null;
}

export function resolveSessionId(ctx, config = {}, fallback = '') {
  if (!config.useSettings) return String(fallback || config.sessionId || '');
  const settings = readSettings(config);
  if (settings.sessionId !== 'auto') return settings.sessionId;
  const live = ctx?.agents && typeof ctx.agents.list === 'function'
    ? ctx.agents.list().map((agent) => agent.id).filter(Boolean)
    : [];
  const current = currentSession();
  if (current && (!live.length || live.includes(current))) return current;
  return String(config.sessionId || live.at(-1) || '');
}

export function liveSessionIds(ctx) {
  if (!ctx?.agents || typeof ctx.agents.list !== 'function') return [];
  try {
    return ctx.agents.list().map((agent) => agent.id).filter(Boolean);
  } catch {
    return [];
  }
}
