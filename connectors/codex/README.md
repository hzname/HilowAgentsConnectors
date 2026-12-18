# Коннектор для ChatGPT Codex CLI

Забирает события HiLow через MCP, хранит очередь и курсор. Рабочая доставка — прямая, в App Server, владеющий потоком (`adapter.kind: "codex-app-server"`): `thread/read` проверяет активный ход, затем `turn/steer` с `expectedTurnId`; успех — ответ с `turnId`. Если App Server/активный ход недоступен, событие остаётся локально со стадией `unavailable`, в queue не отправляется. `adapter.kind: "codex"` (команда `codex queue --resume`) оставлен только как явный legacy/manual-режим и не является fallback для прямой доставки.

Прямой маршрут требует, чтобы App Server, доступный коннектору, владел выбранным потоком. Отдельный standalone daemon не видит потоки настольного Codex; для desktop-потока без согласованного endpoint/remote-control коннектор обязан показывать `unavailable`. `proxy.mjs` используется отдельно для MCP-инструментов, чтобы Gate действовал на инструменты.

Важно для живой приёмки: доставка в уже активную/занятую сессию требует локального app-server daemon Codex (packaged CLI или standalone installer). Store-сборка `0.178.0-alpha.5` не содержит полного локального пакета: `codex app-server daemon start` завершается ошибкой «this CLI has no complete local package»; standalone Codex CLI 0.178.0 с запущенным daemon работает. `resume` по умолчанию `true`: после постановки в очередь коннектор вызывает `codex queue ... --resume`, чтобы активная/ожидающая сессия обработала сообщение; при занятом ходе resume может не сработать, но сообщение остаётся в очереди. Для старого Store-окружения без daemon сообщение останется в очереди до следующего resume/TUI; mock-приёмка и доставка в очередь при этом работают.

## Запуск

```bash
cd connectors/codex
cp config.example.json config.json
node src/cli.mjs run --config config.json
```

Минимальная конфигурация:

```json
{
  "stateDir": "./state",
  "connections": [{
    "connectionId": "codex-main",
    "mcpUrl": "https://hilow24.ru/mcp",
    "tokenRef": "file:./token",
    "target": { "type": "session", "id": "auto" },
    "adapter": { "kind": "codex-app-server", "command": "C:/path/to/codex.exe" },
    "gate": "read_only",
    "enabled": true
  }]
}
```

`target.id` — UUID/имя thread Codex. `auto` берёт последний thread из `~/.codex/session_index.jsonl`. `command` — путь к `codex.exe` или `codex` в PATH. Если установлена Windows Store-версия, путь обычно `C:/Program Files/WindowsApps/OpenAI.Codex_<версия>_.../app/resources/codex.exe`. Для тестов и автоматизации поддерживается `adapter.args` — префикс аргументов перед `queue` (например, путь к fake-скрипту).

## Настройки

Файл `~/.codex/hilow-connector/settings.json` (в WSL `/mnt/c/Users/<user>/.codex/hilow-connector/settings.json`; переопределяется `HILOW_CODEX_SETTINGS` или `settingsPath`):

```json
{ "gate": "read_only", "thread": "auto", "hilowUrl": "https://hilow24.ru/mcp" }
```

- `gate` (`read_only` / `auto` / `full`) и `thread` перечитываются без перезапуска коннектора и прокси.
- `hilowUrl` имеет приоритет над `mcpUrl` из config (`settings.hilowUrl` → `config.json`); смена адреса применяется после перезапуска, очередь прежнего сервера сохраняется.
- `thread: "auto"` оставляет выбор последнего thread за адаптером; конкретный UUID/имя фиксирует получателя.

## MCP через Gate-прокси

Чтобы Gate действовал на MCP-инструменты, в `~/.codex/config.toml` замените прямой сервер на stdio-прокси коннектора:

```toml
[mcp_servers.hilow]
command = "/path/to/node"
args = ["/path/to/HilowAgentsConnectors/connectors/codex/src/proxy.mjs", "--config", "/path/to/config.json", "--connection", "codex-main"]
```

Токен остаётся в `tokenRef` конфигурации коннектора, а не в `config.toml`. Прокси отдаёт `connector_status` и все MCP-инструменты HiLow; при `read_only` записи блокируются, при `auto` действуют поручения/подтверждения, при `full` разрешены все действия.

## CLI

`run` — цикл опроса, `once` — один проход, `status` — состояние и очередь, `snapshot` — снимок доступного, `approve`/`deny` — подтверждения Gate, `call` — вызов инструмента. `reload` конфигурации выполняется при изменении файла; смена `mcpUrl`/токена требует перезапуска.

## Локальная панель и привязка

`npm run panel` поднимает HTTP-панель на `127.0.0.1:47890` (или `HILOW_CODEX_PANEL_PORT` / `--port`). `POST /api/v1/pair` с `{ hilowUrl, code }` (можно передать `connectionId`) вызывает `POST /api/connector-devices/claim`, сохраняет привязки по `connectionId` в `state/device.json` и не отдаёт токен в ответах. `connectionId` из claim должен совпадать с `connectionId` локального подключения; отметки каждого подключения отправляются только его `deviceToken` (непривязанное подключение пропускается). В `POST /api/v1/report` и фоновом цикле панель отправляет отметки `received`/`route_unavailable`/`failed`/`appeared` на `POST /api/connector-devices/diagnostics`; `processed` без явного ack не отправляется. `GET /api/v1/sessions` отдаёт thread из `~/.codex/session_index.jsonl`, `GET /api/v1/status` — состояние без секретов. Панель также умеет `POST/PATCH /api/v1/connections`, `POST /connections/:id/pause|enable|target`: конфигурация пишется атомарно, работающий коннектор перечитывает `enabled`/`gate`/`target` (новый `connectionId` требует перезапуска).

Отправка отметок устойчива к временным ошибкам: ключ считается отправленным только после accepted от HiLow; 502/сеть оставляют его для следующего прохода, большие наборы идут батчами по 100 без потери хвоста.

## Диагностика доставки

`state.json` хранит по каждому событию запись `deliveries[eventId]`: `seq`, `type`, `subject`, `target`, `thread`, `turnId`, `queuedAt`, `stage`, `attempts`, `reasonCode`, `reason`, `retryable`. Для direct-режима `stage: "appeared"` ставится только после `turn/steer` и повторного `thread/read`, подтвердившего `eventId` в потоке; без этого — `failed` или `route_unavailable` (событие остаётся локально). `sessionAt`/`processedAt` пока `null`, пока нет канала ack; `status` отдаёт последние 50 записей. Legacy queue-режим использует `queued_codex`; он не считается прямой доставкой.

## Проверки

```bash
npm test                       # unit: очередь, курсор, дедупликация, Gate, восстановление
npm run acceptance             # mock HiLow + fake Codex queue
npm run acceptance:live        # живой HiLow и Codex (нужны config.json и токен)
```

Живая проверка: событие HiLow доставляется в занятую сессию Codex, после успешного `codex queue` повторно не отправляется, после рестарта коннектор продолжает с курсора, Gate `read_only`/`auto`/`full` действует через прокси.
