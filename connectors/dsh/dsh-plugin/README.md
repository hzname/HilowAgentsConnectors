# @local/dsh-hilow-connector

Cordis-плагин DeepSeek Harness (DSH): доставка событий HiLow из spool-каталога коннектора в сессию агента.

Пакет — бандл DSH (`dsh.bundle.patch` → `cordis.patch.yml` и `dsh.client` → `client.js`), поэтому виден в интерфейсе DSH (Plugins) как установленный плагин с названием/описанием из `locale/*.json` и кнопкой **Configure** у строки `hilow-connector`.

## Что делает

- читает `<dir>/*.json` (envelope `connector.mjs`) и собирает пачку событий в user-сообщение с источником `plugin:hilow-connector`;
- `ctx.agents.get(sessionId)` → `agent.followup(message)` + `ctx.sessions.flush(agent.session)` — ход начинается сразу;
- доставленные файлы → `<dir>/processed/` (повтор не дублирует);
- пока сессия не открыта в DSH — файлы ждут в inbox.
- страница **Configure** показывает живые сессии DSH, текущую открытую сессию, выбор `Авто`/конкретной сессии и уровень Gate; сохраняет их в `~/.dsh/hilow-connector/settings.json`.

## Настройка через Plugins

Откройте **Plugins → @local/dsh-hilow-connector → Configure**. Страница общается с Host-частью через локальный HTTP `http://127.0.0.1:17890/api/hilow-connector` (только loopback, CORS для страницы DSH).

- **Сессия**: `Авто` разрешается Host-плагином по последней открытой сессии из `%APPDATA%/@deepseek-ai/dsh-desktop/Local Storage/leveldb` (последнее вхождение `dsh.sessions.current`), иначе берётся `sessionId` из config строки. Конкретная сессия имеет приоритет.
- **Gate**: `read_only`, `auto`, `full`. Host-плагин пишет значение в общий файл; коннектор перечитывает его без перезапуска при каждом цикле/вызове Gate.
- **Адрес HiLow**: поле «Адрес HiLow (URL MCP)» (`hilowUrl`) на той же странице Plugin; http/https без пробелов, по умолчанию берётся `connection.mcpUrl` из config или `https://hilow24.ru/mcp`. Приоритет: `settings.hilowUrl` → `config.json connections[].mcpUrl`. Смена адреса применяется после перезапуска коннектора и MCP-прокси; работающая очередь остаётся на прежнем сервере.
- **Только важные события**: включено по умолчанию. Важные (`task.created`, `task.moved`, `task.deleted`, `message.created`, `task.assignee.changed` с добавлением исполнителя) будят агента; служебные (`task.updated`, изменения без назначения, вложения, правки/удаления сообщений) копятся в inbox и доставляются одной пачкой с ближайшим важным. Выключение возвращает доставку всех событий.
- **Файл**: `~/.dsh/hilow-connector/settings.json`, формат `{ "sessionId": "auto" | "session-…", "gate": "read_only" | "auto" | "full", "hilowUrl": "https://…/mcp" }`. На WSL это `/mnt/c/Users/<user>/.dsh/hilow-connector/settings.json`; путь можно переопределить `HILOW_DSH_SETTINGS` или `settingsPath` в config коннектора.
- Gate реально ограничивает MCP-запросы только через `proxy.mjs`; перевод `servers.hilow` на Gate-прокси — отдельный шаг.
- Host-плагин читает `sessionId` из settings на каждом цикле доставки; коннектор — Gate и явный `sessionId` из settings. Изменения применяются без перезапуска (Host — со следующего тика, коннектор — со следующего цикла/вызова).

## Установка

1. Пакет лежит в `~/.dsh/profiles/desktop/node_modules/@local/dsh-hilow-connector` (link на `C:/Users/<user>/Documents/deepseek-harness/default-workspace/plugins/dsh-hilow-connector`).
2. В `~/.dsh/profiles/desktop/package.json`: `dependencies["@local/dsh-hilow-connector"] = "link:…"` и `dsh.profile.bundles += "@local/dsh-hilow-connector"`.
3. Настройки строки `hilow-connector` — в `cordis.patch.yml` пакета (`dir`, `sessionId`) или переопределением в `~/.dsh/profiles/desktop/cordis.patch.yml` по id.
4. Перезапуск DSH.

Локальный HTTP API страницы: порт `17890` (переопределяется `apiPort` в config строки `hilow-connector`; клиентская страница использует этот же порт по умолчанию).

## Параметры config

`dir` (обязательный), `sessionId` (обязательный, `session-<uuid>`), `intervalMs` (1000), `maxEvents` (8), `maxChars` (3500), `prefix`.

## Проверки

```bash
node --test test/plugin.test.mjs
```

## Лицензия

HilowAgentsConnectors License 1.0 (LicenseRef-HAC-1.0).
