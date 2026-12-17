/* Общие настройки Codex-коннектора (Gate, адрес HiLow, целевой thread). */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CODEX_GATE_MODES = ['read_only', 'auto', 'full'];

export function defaultCodexSettingsPath() {
  if (process.env.HILOW_CODEX_SETTINGS) return process.env.HILOW_CODEX_SETTINGS;
  if (process.platform === 'win32') return path.join(os.homedir(), '.codex', 'hilow-connector', 'settings.json');
  return '/mnt/c/Users/Lenovo/.codex/hilow-connector/settings.json';
}

export function readCodexSettings(file) {
  if (!file) return null;
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!value || typeof value !== 'object') return null;
    const thread = value.thread === 'auto' || (typeof value.thread === 'string' && value.thread.trim())
      ? String(value.thread).trim()
      : null;
    const gate = CODEX_GATE_MODES.includes(value.gate) ? value.gate : null;
    const rawUrl = typeof value.hilowUrl === 'string' ? value.hilowUrl.trim() : '';
    const hilowUrl = /^https?:\/\/\S+$/.test(rawUrl) ? rawUrl : null;
    return { thread, gate, hilowUrl };
  } catch {
    return null;
  }
}

export function applyCodexSettings(connection, settings) {
  if (!settings) return;
  if (settings.gate) connection.gate = settings.gate;
  if (settings.thread && settings.thread !== 'auto') {
    connection.target = { ...connection.target, id: settings.thread };
  }
}
