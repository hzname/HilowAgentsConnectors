/* Общий файл настроек DSH-коннектора: валидация, атомарная запись, выбор сессии. */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { normalizeSettings, readSettings, writeSettings, resolveSessionId } from '../src/settings.mjs';

function tempFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hilow-settings-')), 'settings.json');
}

test('normalizeSettings: допустимые и недопустимые значения', () => {
  assert.deepEqual(normalizeSettings({ sessionId: 'auto', gate: 'auto', hilowUrl: 'https://example.test/mcp', importantOnly: false }, { sessionId: 'session-00000000-0000-0000-0000-000000000000', gate: 'read_only', hilowUrl: 'https://hilow24.ru/mcp', importantOnly: true }), { sessionId: 'auto', gate: 'auto', hilowUrl: 'https://example.test/mcp', importantOnly: false });
  assert.deepEqual(normalizeSettings({ sessionId: 'bad', gate: 'root', hilowUrl: 'ftp://bad url' }, { sessionId: 'auto', gate: 'read_only', hilowUrl: 'https://hilow24.ru/mcp', importantOnly: true }), { sessionId: 'auto', gate: 'read_only', hilowUrl: 'https://hilow24.ru/mcp', importantOnly: true });
});

test('writeSettings/readSettings: атомарно сохраняют и читают значения', () => {
  const file = tempFile();
  const config = { settingsPath: file, initialSettings: { sessionId: 'auto', gate: 'read_only', hilowUrl: 'https://hilow24.ru/mcp', importantOnly: true } };
  assert.deepEqual(writeSettings(config, { sessionId: 'session-11111111-1111-1111-1111-111111111111', gate: 'full', hilowUrl: 'https://example.test/mcp', importantOnly: false }), {
    sessionId: 'session-11111111-1111-1111-1111-111111111111',
    gate: 'full',
    hilowUrl: 'https://example.test/mcp',
    importantOnly: false
  });
  assert.deepEqual(readSettings(config), {
    sessionId: 'session-11111111-1111-1111-1111-111111111111',
    gate: 'full',
    hilowUrl: 'https://example.test/mcp',
    importantOnly: false
  });
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['settings.json']);
});

test('resolveSessionId: settings перекрывает config, auto оставляет fallback при отсутствии current', () => {
  const file = tempFile();
  writeSettings({ settingsPath: file }, { sessionId: 'session-22222222-2222-2222-2222-222222222222', gate: 'auto' });
  const ctx = { agents: { list: () => [] } };
  assert.equal(resolveSessionId(ctx, { useSettings: true, settingsPath: file, sessionId: 'session-33333333-3333-3333-3333-333333333333' }), 'session-22222222-2222-2222-2222-222222222222');
  writeSettings({ settingsPath: file }, { sessionId: 'auto', gate: 'auto' });
  const appData = process.env.APPDATA;
  process.env.APPDATA = path.join(path.dirname(file), 'no-leveldb');
  try {
    assert.equal(resolveSessionId(ctx, { useSettings: true, settingsPath: file, sessionId: 'session-33333333-3333-3333-3333-333333333333' }), 'session-33333333-3333-3333-3333-333333333333');
  } finally {
    if (appData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = appData;
  }
  assert.equal(resolveSessionId(ctx, { sessionId: 'session-33333333-3333-3333-3333-333333333333' }), 'session-33333333-3333-3333-3333-333333333333');
});

test('readSettings: без файла берёт Gate из config коннектора', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hilow-connector-config-'));
  const connectorConfig = path.join(dir, 'config.json');
  fs.writeFileSync(connectorConfig, JSON.stringify({ connections: [{ connectionId: 'dsh-main', gate: 'auto', mcpUrl: 'https://example.test/mcp' }] }));
  const file = path.join(dir, 'settings.json');
  const settings = readSettings({ settingsPath: file, connectorConfigPath: connectorConfig });
  assert.equal(settings.gate, 'auto');
  assert.equal(settings.hilowUrl, 'https://example.test/mcp');
});
