# Локальная часть Codex-коннектора: контракт с HiLow

Версия 2. Владелец локальной части: `connectors/codex`; HiLow-часть хранит метаданные, права и показывает диагностику. Формат отметок — v2 из уточнения Администратора.

## 1. Границы

HiLow не получает и не хранит секреты коннектора. В HiLow передаются только:

- `tokenRef` вида `env:NAME` (имя переменной, не значение);
- `mcpUrl` (`https://.../mcp`) и имя подключения (unique в пространстве);
- метаданные устройства, thread, состояния и диагностические отметки.

Локально хранятся: токен HiLow, `deviceToken`, `tokenRef`, id устройства и состояние подключений. Локальная панель доступна только на `127.0.0.1` (по умолчанию порт 47890; `HILOW_CODEX_PANEL_PORT`). Мутации требуют `Origin` локальной панели и заголовок `X-Hilow-Panel: 1`; ответы не кэшировать.

## 2. Подключение

`POST /api/v1/connections` создаёт подключение **на паузе** (`paused: true`, `enabled: false`):

```json
{
  "name": "Codex QA",
  "projectId": "p...",
  "subscriptions": { "assign": true, "mentions": true, "comments": false },
  "mcpUrl": "https://hilow24.ru/mcp",
  "tokenRef": "env:HILOW_CODEX_TOKEN",
  "gate": "read_only",
  "fullConfirmed": false,
  "resume": true,
  "delivery": "direct",
  "target": { "threadId": null, "auto": false }
}
```

Правила: `tokenRef` только `env:NAME`; `gate=full` требует `fullConfirmed: true`; у каждого подключения свои `connectionId`, `settingsPath`, `stateDir`; запись конфигурации атомарная, при ошибке остаётся прежняя. `subscriptions` и `projectId` передаются в HiLow для фильтрации потока; локальный коннектор дополнительно не ставит в очередь события вне выбранного проекта/типа.

Рабочая доставка (`delivery: "direct"`, по умолчанию) идёт только в App Server, который владеет выбранным потоком: `turn/steer` для активного хода с `expectedTurnId` либо `turn/start` для явно разрешённого свободного потока. `codex queue` не является рабочим маршрутом и не используется как скрытый fallback: без доступного App Server, активного хода/потока или без подтверждения владения событие остаётся локально со стадией `route_unavailable`, в HiLow не отправляется и не считается доставленным. Режим `delivery: "queue"` допустим только как явно выбранный ручной/legacy-режим; в интерфейсе он не должен выглядеть как прямая доставка.

`PATCH /api/v1/connections/:id` меняет только переданные поля. `POST /connections/:id/pause|enable|trial|retry`:

- `pause` останавливает опрос, очередь сохраняется;
- `enable` включает рабочие события (не раньше успешного trial);
- `trial` создаёт локальное событие `connector.trial` с `manual: true` без изменений в HiLow; допускается при `paused: true`;
- `retry` разрешён только для события, не дошедшего до `queued`; для `queued`/`appeared`/`processed` возвращает `409`.

Смена получателя: новые события идут на новый thread, уже стоящие в очереди сохраняют прежний `queuedTargets`; в ответе — число ожидающих событий. Если thread исчез, `recipientAvailable=false`, подключение автоматически ставится на паузу до выбора нового.

## 3. Устройство и привязка

HiLow (UI «Настройки → Интеграции → Codex») создаёт одноразовый код привязки (согласовано: код выдаёт HiLow):

```http
POST /api/connector-devices/pairing-codes
{ "connectionId": "codex-main" }
→ { "code": "ABCD-EFGH", "expiresAt": "..." }
```

TTL 10 минут, код одноразовый, в базе HiLow хранится только хеш.

Пользователь вводит код в локальной панели (или открывает её по ссылке из HiLow). Панель вызывает HiLow:

```http
POST https://<hilow>/api/connector-devices/claim
{ "code": "ABCD-EFGH", "device": { "id": "<uuid>", "name": "PC-1", "os": "Windows", "connectorVersion": "..." } }
→ { "deviceId": "...", "deviceToken": "..." }
```

`deviceToken` остаётся локально и используется только для отправки диагностики:

```http
POST /api/connector-devices/diagnostics
Authorization: Bearer <deviceToken>
{ "marks": [ ... ] }
→ { "accepted": 1, "rejected": [{ "index": 0, "code": "..." }] }
```

Диагностика принимает до 100 отметок за запрос; идемпотентность по `(eventId, stage, attempt)`. HiLow хранит только хеш `deviceToken`, список устройств и метаданные; `deviceToken` можно отозвать. `GET /api/connector-devices` (пользовательский сеанс) возвращает устройства и последние метаданные; `DELETE /api/connector-devices/:id` отзывает. Управление — владелец/админ пространства; менеджер проекта — только свои проекты.

## 4. Сессии

`GET /api/v1/sessions` возвращает только разрешённые на устройстве сессии:

```json
{ "sessions": [{ "threadId": "...", "name": "Guardian review", "project": "path", "updatedAt": "...", "active": false }] }
```

Поля: короткий id при совпадении имён, название, проект, время активности. `POST /connections/:id/target` принимает `{ "threadId": "..." }`; `threadId=caller` разрешён только при известном id вызывающего потока (заголовок/параметр локальной панели), иначе `400`; обычному браузеру панель предлагает открыть локальную панель. `target.auto` выбирает последний thread; при исчезновении — пауза.

## 5. Диагностические отметки

Формат HiLow и локальной части:

```json
{
  "schema": 1,
  "deviceId": "d...",
  "connectionId": "codex-main",
  "eventId": "ev_...",
  "seq": 4479,
  "targetThreadId": "01a...",
  "stage": "received|route_unavailable|failed|appeared|processed",
  "at": "2026-12-18T00:00:00.000Z",
  "manual": false,
  "attempt": 1,
  "reasonCode": "",
  "reason": "direct_route_unavailable",
  "retryable": false,
  "evidence": { "kind": "journal|app_server|ack", "detail": "" },
  "ackId": null
}
```

`received` — коннектор принял событие HiLow и записал локально `eventId`, `seq`, маршрут. `route_unavailable` — прямой маршрут к App Server, владеющему `targetThreadId`, недоступен: daemon не видит поток, App Server не отвечает или поток не активен; `retryable: true`, событие остаётся у коннектора, UI показывает «Недоступно — прямая доставка в активный поток невозможна (причина)». `failed` — попытка прямой доставки отклонена, есть `reasonCode`/`reason`, `retryable` по причине. `appeared` — App Server подтвердил вставку события в поток (`threadId` + `eventId`), только по этому доказательству. `processed` — идемпотентный ack получателя по `eventId` и тому же `threadId`, ровно один. `queued` как этап доставки не используется; существующий queue-режим в приёмку HQA-482 не входит. `appeared`/`processed` без доказательства не отправляются; в UI последний доказанный этап и «Подтверждения пока нет».

Идемпотентность: ключ `(eventId, stage, attempt)`; повтор с тем же телом — `200/no-op`; HiLow добавляет `receivedAt`. `processed` — один на `eventId`: повтор с тем же `ackId` — `200`, другой `ackId` — `409`. `processed` передаётся отметкой в diagnostics с `evidence.kind: "ack"` и `ackId`; отдельная ручка ack не нужна. После `appeared`/`processed` повторной отправки нет; при неясном результате прямого вызова сверять `eventId` до повтора. `retryable` до `appeared` — по причине; `failed`/`route_unavailable` — безопасный повтор.

Стороны записи: HiLow — `eventId`/`seq`, метаданные connection (name/project/subscriptions/gate/pause), pairing-коды, приём отметок и ack; коннектор — device-метаданные в claim/heartbeat, отметки этапов, ack после явного подтверждения получателя; `manual` — инициатор ручной проверки; `reason`/`reasonCode` — сторона, обнаружившая отказ. Текст события, сообщения, названия и содержимое личных сессий в HiLow не передаются: только идентификаторы, статусы, времена, причины и `evidence.detail` без содержимого.

Локально уже есть `state.deliveries[eventId]` (`received`/`queued_codex` для legacy queue, `queuedAt`, `attempts`, `lastError`) и `status` последних 50 записей. Для direct-режима добавляются `route_unavailable`/`failed`/`appeared`, `targetThreadId`, причина и evidence; `queued_codex` не отправляется в HiLow как прямой успех. Канал ack для `processed` ещё не реализован.

## 6. Локальные API (минимум)

```text
GET  /api/v1/status
GET  /api/v1/sessions
GET  /api/v1/connections
POST /api/v1/connections
PATCH /api/v1/connections/:id
POST /api/v1/connections/:id/pause
POST /api/v1/connections/:id/enable
POST /api/v1/connections/:id/trial
POST /api/v1/connections/:id/retry
POST /api/v1/connections/:id/target
GET  /api/v1/diagnostics?connectionId=&eventId=
POST /api/v1/pair
```

`status` не содержит токенов и путей к файлам с секретами. `GET /api/v1/connections` возвращает только `tokenRef` и `hasToken: true`, без значения. `POST /api/v1/pair` принимает `{ "hilowUrl", "code" }`, выполняет claim и сохраняет `deviceToken`; ответ — `{ deviceId, connectionId? }`. Для прямого маршрута в `status` показывается `directRoute: { available, appServer, threadId, activeTurnId, reason }`; если `available:false`, флаг `queueFallback:false`.

## 7. Согласовано с HiLow-стороной

1. Код привязки выдаёт HiLow; `POST /api/connector-devices/pairing-codes` с `{ connectionId }`, TTL 10 минут, одноразовый; в базе хеш.
2. `claim` без пользовательской авторизации (код = разрешение); diagnostics — Bearer deviceToken, до 100 отметок, ответ `{ accepted, rejected }`, идемпотентность по `(eventId, stage, attempt)`; `GET/DELETE /api/connector-devices` для пользователя.
3. `connector.trial`, `manual: true`, synthetic: только диагностика «Пробная доставка», не событие ленты и не уведомление.
4. Фильтрация — на HiLow по `connection.projectId` и `subscriptions` (`assign`, `mentions`, `comments`), локальный коннектор дублирует как страховку. Для MVP коннектор продолжает опрашивать поток своим токеном (см. уточнение ниже).
5. `appeared` — только App Server подтвердил вставку события в поток (`threadId` + `eventId`); `processed` — только явный ack с тем же `eventId` и `threadId`, один на `eventId`; до канала подтверждения эти этапы не отправляются, UI показывает последний доказанный этап и «Подтверждения пока нет». `queued` как этап не используется.
6. У каждого экземпляра свои `connectionId/settingsPath/stateDir`; запись атомарная; смена target при непустой очереди сохраняет `queuedTargets`; исчезновение thread → `recipientAvailable=false` и auto-pause; `gate=full` только с `fullConfirmed=true`; `tokenRef` только `env:NAME`; секреты в HiLow не попадают.
7. **Открыто:** как локальный коннектор находит App Server, владеющий активным потоком desktop-приложения (control socket / remote-control / URL, разрешённый владельцем). Отдельный standalone daemon не владеет desktop-потоком и не считается прямым маршрутом; до согласования direct-режим показывает `route_unavailable`, а не отправляет в queue.
8. **Уточнить:** в ответе HiLow указан опрос `/api/events?after=`; наш локальный коннектор сейчас использует MCP `wait_for_events` и хранит курсор события. Нужно подтвердить, какой транспорт считать MVP-каналом; для прямой доставки это не влияет на этапы `appeared/processed`.
