/* Чтение общих настроек DSH-коннектора (Windows-плагин и WSL-коннектор). */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DSH_GATE_MODES = ['read_only', 'auto', 'full'];

export function defaultDshSettingsPath() {
  if (process.env.HILOW_DSH_SETTINGS) return process.env.HILOW_DSH_SETTINGS;
  if (process.platform === 'win32') return path.join(os.homedir(), '.dsh', 'hilow-connector', 'settings.json');
  return '/mnt/c/Users/Lenovo/.dsh/hilow-connector/settings.json';
}

export function readDshSettings(file) {
  if (!file) return null;
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!value || typeof value !== 'object') return null;
    const sessionId = value.sessionId === 'auto' || /^session-[0-9a-f-]{36}$/.test(String(value.sessionId || ''))
      ? String(value.sessionId)
      : null;
    const gate = DSH_GATE_MODES.includes(value.gate) ? value.gate : null;
    const rawUrl = typeof value.hilowUrl === 'string' ? value.hilowUrl.trim() : '';
    const hilowUrl = /^https?:\/\/\S+$/.test(rawUrl) ? rawUrl : null;
    return { sessionId, gate, hilowUrl };
  } catch {
    return null;
  }
}

/** Применить настройки к подключению: Gate и явно выбранная сессия. */
export function applyDshSettings(connection, settings) {
  if (!settings) return;
  if (settings.gate) connection.gate = settings.gate;
  if (settings.sessionId && settings.sessionId !== 'auto') {
    connection.target = { ...connection.target, id: settings.sessionId };
  }
}
