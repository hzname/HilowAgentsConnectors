# Матрица событий

Событие описывается парой «объект × действие». Объекты закрыты и перечислены ниже; действия типовые. Новый объект — новая версия контракта, новое действие у существующего объекта — расширение без ломки.

Клиент обязан игнорировать незнакомый тип события и продолжать чтение: расширение матрицы не должно ломать чужие коннекторы.

## Формат события

```json
{
  "eventId": "ev_01J9Z5K4",
  "seq": 184223,
  "type": "message.created",
  "at": "2026-12-12T21:14:03.412Z",
  "actor": { "id": "u1c74c32a405aa704", "name": "Разработчик QA" },
  "subject": {
    "object": "message",
    "id": "m_884211",
    "projectId": "p4e0096969e45ba8c",
    "taskId": "t933a2589f8869f95",
    "chatId": "chabbb64b9229fe7e3",
    "code": "HQA-238",
    "title": "Деплой 0.5.12"
  },
  "data": { "text": "выложено", "attachments": [] },
  "revision": 7
}
```

- `seq` — монотонный номер в пределах сервера; по нему строится курсор.
- `eventId` — уникален в пределах сервера. Ключ дедупликации у клиента — `connectionId + eventId` (у разных серверов идентификаторы могут совпасть).
- `revision` — версия сущности после изменения; клиент отбрасывает событие, если у него уже есть состояние новее.
- `data` — только изменённые поля, а не сущность целиком. С HiLow 0.5.20 перевод задачи
  даёт отдельное `task.moved` (`from`/`to`), смена исполнителя — `task.assignee.changed`
  (`added[]`/`removed[]`).

## Объекты и действия

| Объект | Действия | Поля `data` | По умолчанию |
|---|---|---|---|
| `message` | created, updated, deleted | text, attachments, replyTo | да |
| `chat_member` | added, removed | userId, role | да |
| `attachment` | added, deleted | fileId, name, size, version | да |
| `task` | created, updated, moved, deleted | изменённые поля, from, to | да |
| `task.assignee` | changed | added[], removed[] | да |
| `chat` | created, archived | title, kind, members | нет |
| `checklist_item` | created, updated, deleted, checked | text, done, position | нет |
| `task_link` | created, deleted | kind, targetTaskId | нет |
| `project` | created, updated, archived | name, prefix | нет |
| `project_member` | added, removed, role_changed | userId, role | нет |
| `column` | created, updated, deleted, moved | name, position | нет |
| `time_entry` | started, stopped, created, updated, deleted | minutes, userId, taskId | нет |
| `approval` | requested, decided, cancelled | routeId, decision, comment | нет |
| `file_version` | added | fileId, version, name, size | нет |

Двенадцать включённых по умолчанию: `message.created`, `message.updated`, `message.deleted`, `chat_member.added`, `chat_member.removed`, `attachment.added`, `attachment.deleted`, `task.created`, `task.updated`, `task.moved`, `task.deleted`, `task.assignee.changed`.

## Что не является событием

- служебные записи: чтение, просмотр, открытие карточки;
- присутствие и статусы «онлайн»;
- собственные технические события коннектора: попытки доставки, ошибки соединения — они живут в журнале решений коннектора, а не в HiLow;
- уведомления: они отправляются существующим механизмом HiLow и событием журнала не дублируются.
