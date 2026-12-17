# Коннектор для DeepSeek Harness (DSH)

Реализация контракта 1.6 для DeepSeek Harness 0.3: коннектор забирает события HiLow через MCP, складывает их в spool-каталог, а Cordis-плагин `@local/dsh-hilow-connector` доставляет их в сессию агента DSH (`agent.followup` + `ctx.sessions.flush`).

Зависимостей нет: Node.js 20+ и встроенные модули. Ядро коннектора то же, что у `connectors/hermes`: конфигурация, MCP-клиент HiLow, очередь и курсор, Gate, прокси, CLI (см. `connectors/hermes/README.md` — разделы «Подключения», «Доставка», «Gate», «Восстановление» действуют и здесь).

## Что внутри

| Файл | Назначение |
|---|---|
| `src/*.mjs` | ядро коннектора (как у Hermes-коннектора): очередь, курсор, Gate, прокси, CLI |
| `dsh-plugin/` | Cordis-плагин DeepSeek Harness: spool → сессия DSH |
| `test/unit.test.mjs` | модульные проверки ядра |
| `test/acceptance/` | приёмочные сценарии раздела 7 контракта (mock и live) |

## Как работает

```
HiLow (MCP wait_for_events) → коннектор (очередь, курсор, Gate) → spool-каталог
  → dsh-plugin: readdir → пачка событий → agent.followup(message) → flush → processed/
```

Пример `config.json`:

```json
{
  "stateDir": "./state",
  "connections": [{
    "connectionId": "dsh-main",
    "mcpUrl": "https://hilow24.ru/mcp",
    "tokenRef": "file:/home/user/.dsh/hilow-connector/token",
    "target": { "type": "session", "id": "<DSH session id>" },
    "adapter": { "kind": "spool", "dir": "./inbox" },
    "gate": "read_only",
    "enabled": true,
    "poll": { "timeoutSeconds": 20, "limit": 100, "minIntervalMs": 1000 }
  }]
}
```

- `target.id` — id сессии DSH; он же `sessionId` в конфиге плагина. Пока сессия не открыта в DSH, файлы ждут в inbox и доставляются, когда агент появится.
- Настройки страницы **Configure** в DSH (`~/.dsh/hilow-connector/settings.json`) перекрывают `sessionId` (кроме `auto`) и `gate` подключения; коннектор перечитывает файл без перезапуска. `auto` разрешает Host-плагин по последней открытой сессии DSH.
- `hilowUrl` из того же файла перекрывает `mcpUrl` подключения при загрузке конфигурации (приоритет `settings.hilowUrl` → `config.json`). Смена адреса не переключает очередь на лету: нужен перезапуск коннектора/прокси, состояние прежнего сервера сохраняется.
- `importantOnly` в общем settings (Host-плагин, по умолчанию `true`): важные события будят агента, служебные копятся и доставляются с ближайшим важным; `false` возвращает доставку всех событий.
- Плагин берёт агента через `ctx.agents.get(sessionId)`, строит user-сообщение с источником `plugin:hilow-connector` (producer-owned kind, формат сессии v4), вызывает `agent.followup(message)` (будит драйвер: ход начинается сразу) и `ctx.sessions.flush(agent.session)`. Доставленные файлы переносятся в `<dir>/processed/` — повтор не дублирует события (имя файла содержит seq и eventId).

## Установка плагина в DSH

1. Скопировать `dsh-plugin/` в профиль DSH:
   `C:\Users\<user>\.dsh\profiles\desktop\node_modules\@local\dsh-hilow-connector\`.
2. В `~/.dsh/profiles/desktop/cordis.patch.yml` добавить в `insert:`:
   ```yaml
   - id: hilow-connector
     name: '@local/dsh-hilow-connector'
     config:
       dir: 'C:/Users/<user>/.dsh/hilow-connector/inbox'
       sessionId: '<DSH session id>'
   ```
3. Перезапустить DSH (профиль desktop).

Параметры плагина: `dir` (обязательный, spool-каталог коннектора), `sessionId` (обязательный), `intervalMs` (1000), `maxEvents` (8), `maxChars` (3500), `prefix`.

## Проверки

```bash
cd connectors/dsh
npm test                                           # ядро: модульные, без сети
npm run acceptance                                 # 15 сценариев раздела 7 на mock-HiLow
npm run acceptance:live                            # против прод-HiLow (HILOW_TEST_URL/TOKEN/CHAT_ID)
node --test dsh-plugin/test/plugin.test.mjs        # плагин: формат, доставка, ожидание сессии
```

## MCP DSH через Gate-прокси

Чтобы выбранный в настройках плагина Gate действовал на MCP-инструменты HiLow, строка `mcp-manager` в `~/.dsh/profiles/desktop/cordis.patch.yml` переводится с `streamable-http` на stdio-прокси коннектора (токен остаётся в `tokenRef` коннектора, в профиле не хранится):

```yaml
- id: mcp-manager
  config:
    servers:
      hilow:
        transport: stdio
        command: wsl.exe
        args:
          - -e
          - node
          - /home/sg/projects/HilowAgentsConnectors/connectors/dsh/src/proxy.mjs
          - --config
          - /home/sg/.dsh-connector/config.json
          - --connection
          - dsh-main
        enabled: true
```

Переключение транспорта требует одного чтения профиля DSH при старте/перезагрузке; после этого Gate перечитывается прокси из общего `settings.json` без перезапуска (`runner.refreshSettings()` в `evaluate`/`status`). В DSH появляется дополнительный инструмент `connector_status`.

## Лицензия

HilowAgentsConnectors License 1.0, см. `../LICENSE`.
