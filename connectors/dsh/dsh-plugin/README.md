# @local/dsh-hilow-connector

Cordis-плагин DeepSeek Harness (DSH): доставка событий HiLow из spool-каталога коннектора в сессию агента.

Пакет — бандл DSH (`dsh.bundle.patch` → `cordis.patch.yml`), поэтому виден в интерфейсе DSH (Plugins) как установленный плагин с названием/описанием из `locale/*.json`.

## Что делает

- читает `<dir>/*.json` (envelope `connector.mjs`) и собирает пачку событий в user-сообщение с источником `plugin:hilow-connector`;
- `ctx.agents.get(sessionId)` → `agent.followup(message)` + `ctx.sessions.flush(agent.session)` — ход начинается сразу;
- доставленные файлы → `<dir>/processed/` (повтор не дублирует);
- пока сессия не открыта в DSH — файлы ждут в inbox.

## Установка

1. Пакет лежит в `~/.dsh/profiles/desktop/node_modules/@local/dsh-hilow-connector` (link на `C:/Users/<user>/Documents/deepseek-harness/default-workspace/plugins/dsh-hilow-connector`).
2. В `~/.dsh/profiles/desktop/package.json`: `dependencies["@local/dsh-hilow-connector"] = "link:…"` и `dsh.profile.bundles += "@local/dsh-hilow-connector"`.
3. Настройки строки `hilow-connector` — в `cordis.patch.yml` пакета (`dir`, `sessionId`) или переопределением в `~/.dsh/profiles/desktop/cordis.patch.yml` по id.
4. Перезапуск DSH.

## Параметры config

`dir` (обязательный), `sessionId` (обязательный, `session-<uuid>`), `intervalMs` (1000), `maxEvents` (8), `maxChars` (3500), `prefix`.

## Проверки

```bash
node --test test/plugin.test.mjs
```

## Лицензия

HilowAgentsConnectors License 1.0 (LicenseRef-HAC-1.0).
