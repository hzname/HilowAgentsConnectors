#!/usr/bin/env node
/* Проверка коннектора против настоящего тестового HiLow (не эмулятора).
   Запуск:
     HILOW_TEST_URL=https://<тестовый HiLow>/mcp \
     HILOW_TEST_TOKEN=<токен тестового пользователя> \
     [HILOW_TEST_CHAT_ID=<чат, куда можно писать>] \
     npm run acceptance:live
   Сценарии, требующие управления журналом (истёкший курсор, два сервера), проверяются
   приёмочным прогоном на эмуляторе: на живом стенде их не повторить без администратора.
   Лицензия HilowAgentsConnectors License 1.0 (LicenseRef-HAC-1.0). */

import { HilowMcpClient } from '../../src/hilow.mjs';

const url = process.env.HILOW_TEST_URL;
const token = process.env.HILOW_TEST_TOKEN;
const chatId = process.env.HILOW_TEST_CHAT_ID || '';

if (!url || !token) {
  console.error('Нужны HILOW_TEST_URL и HILOW_TEST_TOKEN тестового HiLow.');
  console.error('Пример: HILOW_TEST_URL=https://hilow.example/mcp HILOW_TEST_TOKEN=... npm run acceptance:live');
  process.exit(2);
}

const client = new HilowMcpClient({ mcpUrl: url, token, timeoutMs: 30000 });
const results = [];
function check(name, ok, detail = '') {
  results.push(ok);
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

try {
  const tools = await client.listTools();
  const names = new Set(tools.map((tool) => tool.name));
  check('MCP отвечает и отдаёт список инструментов', tools.length > 0, `${tools.length} инструментов`);
  check('есть wait_for_events', names.has('wait_for_events'));
  check('есть get_snapshot', names.has('get_snapshot'));

  const snapshot = await client.getSnapshot();
  check('снимок содержит курсор журнала', Number.isFinite(Number(snapshot?.cursor)), `cursor=${snapshot?.cursor}`);
  check('снимок содержит проекты и чаты', Array.isArray(snapshot?.projects) && Array.isArray(snapshot?.chats),
    `проектов ${snapshot?.projects?.length ?? 0}, чатов ${snapshot?.chats?.length ?? 0}`);

  const cursor = Number(snapshot?.cursor) || 0;
  const page = await client.waitForEvents(cursor, { timeoutSeconds: 1, limit: 10 });
  check('wait_for_events отвечает структурой events/nextCursor/hasMore',
    Array.isArray(page?.events) && Number.isFinite(Number(page?.nextCursor)) && typeof page?.hasMore === 'boolean',
    `events=${page?.events?.length ?? '?'}, nextCursor=${page?.nextCursor}`);

  if (chatId) {
    const text = `Приёмочная проверка коннектора ${new Date().toISOString()}`;
    const sent = await client.callTool('send_message', { chatId, text });
    check('send_message принят тестовым HiLow', Boolean(sent?.message?.id || sent?.id), `chatId=${chatId}`);
    const after = await client.waitForEvents(cursor, { timeoutSeconds: 5, limit: 50 });
    const found = (after.events || []).find((event) => event.type === 'message.created' && event.data?.text === text);
    check('отправленное сообщение вернулось событием журнала', Boolean(found), found ? `seq=${found.seq}` : 'не найдено за 5 с');
  } else {
    check('проверка отправки и ленты пропущена: не задан HILOW_TEST_CHAT_ID', true);
  }
} catch (error) {
  check(`прогон прерван: ${error.message}`, false);
}

const passed = results.filter(Boolean).length;
console.log(`\nИтог: ${passed}/${results.length}`);
process.exit(passed === results.length ? 0 : 1);
