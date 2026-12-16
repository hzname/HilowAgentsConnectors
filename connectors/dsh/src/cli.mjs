#!/usr/bin/env node
/* Командная строка коннектора.
   Лицензия HilowAgentsConnectors License 1.0 (LicenseRef-HAC-1.0). */

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.mjs';
import { Connector } from './connector.mjs';
import { createLogger } from './store.mjs';

const args = process.argv.slice(2);
function option(name, fallback = null) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : fallback;
}
const configPath = path.resolve(option('config', 'config.json'));
const command = args[0] || 'status';
const logger = createLogger('connector');

async function main() {
  const config = loadConfig(configPath);
  const connector = new Connector({ config });

  if (command === 'run') {
    await connector.init();
    const controller = new AbortController();
    process.on('SIGINT', () => controller.abort());
    process.on('SIGTERM', () => controller.abort());
    logger.info(`запуск: подключений ${config.connections.filter((c) => c.enabled).length}`);
    await connector.run({ signal: controller.signal });
    return;
  }
  if (command === 'once') {
    await connector.init();
    const results = await connector.run({ once: true });
    console.log(JSON.stringify(connector.status(), null, 2));
    /* Частичный сбой виден и в состоянии подключений, и в коде возврата. */
    if (results.some((item) => !item.ok)) process.exitCode = 1;
    return;
  }
  if (command === 'status') {
    console.log(JSON.stringify(connector.status(), null, 2));
    return;
  }
  if (command === 'snapshot') {
    const id = option('connection');
    if (!id) throw new Error('Укажите --connection <id>');
    const runner = connector.runner(id);
    const snapshot = await runner.client.getSnapshot();
    const { writeJsonAtomic } = await import('./store.mjs');
    const { nowIso } = await import('./store.mjs');
    const file = path.join(runner.connection.stateDir, 'snapshot.json');
    writeJsonAtomic(file, { at: nowIso(), cursor: snapshot.cursor, snapshot });
    if (args.includes('--reset')) {
      runner.state.cursor = Number(snapshot.cursor) || 0;
      runner.state.gap = null;
      runner.save();
    }
    console.log(JSON.stringify({ file, cursor: snapshot.cursor, projects: snapshot.projects?.length, tasks: snapshot.tasks?.length, chats: snapshot.chats?.length }, null, 2));
    return;
  }
  if (command === 'approve' || command === 'deny') {
    const id = args[1];
    if (!id) throw new Error(`Укажите id: ${command} <id>`);
    const approval = command === 'approve' ? connector.approve(id) : connector.deny(id);
    console.log(JSON.stringify(approval, null, 2));
    return;
  }
  if (command === 'call') {
    const id = option('connection');
    const tool = option('tool');
    if (!id || !tool) throw new Error('Укажите --connection <id> --tool <name> [--args <json>]');
    let callArgs = {};
    if (option('args')) callArgs = JSON.parse(option('args'));
    const { result, decision } = await connector.call(id, tool, callArgs);
    console.log(JSON.stringify({ decision, result }, null, 2));
    return;
  }
  throw new Error(`Неизвестная команда: ${command}. Доступны run, once, status, snapshot, approve, deny, call`);
}

main().catch((e) => {
  logger.error(e.message);
  process.exit(1);
});
