# HookFlow

Платформа надёжной доставки webhooks: приложение шлёт событие в API, HookFlow подписывает его, доставляет на endpoints
клиентов, повторяет при сбоях и показывает историю попыток. Идея знакома по Svix и Hookdeck, но это учебный проект, и
по масштабу он честно не конкурирует с ними.

## Текущее состояние: M6 из 7 (защита добавлена)

Готов бэкенд целиком: от приёма события до подписанной доставки с ретраями. Дашборд на Next.js (M5) покрыт E2E-сценарием в CI; защита от SSRF, rate limit в Redis и кэш API-ключей добавлены в M6 (`docs/security.md`),
нагрузочных замеров и деплоя нет (M7). Ничего из этого здесь не заявлено как работающее.

Что готово:

- **Аутентификация и роли (M2).** Организации, пользователи (пароли argon2id), сессия в httpOnly cookie (в БД только SHA-256 токена),
  участники с ролями `owner` / `admin` / `viewer`, API-ключи (32 байта CSPRNG, в БД SHA-256, поиск по префиксу, сравнение за постоянное время),
  журнал аудита. Решения: [ADR 0002](docs/adr/0002-opaque-sessions-and-hashed-api-keys.md).
- **Приём событий (M3).** Приложения, endpoints (секрет подписи шифруется AES-256-GCM), типы событий с JSON Schema,
  `POST /v1/apps/:app/messages` с `Idempotency-Key`. Сообщение, доставки и строки outbox пишутся в одной транзакции; outbox-relay на
  `SELECT ... FOR UPDATE SKIP LOCKED` публикует в RabbitMQ с publisher confirms. Если брокер лежит, событие принимается и уходит после его возврата.
  Решения: [ADR 0003](docs/adr/0003-transactional-outbox-per-delivery.md).
- **Доставка (M4).** Подпись HMAC-SHA256 (заголовки `webhook-id`, `webhook-timestamp`, `webhook-signature`, по мотивам Standard Webhooks),
  таймаут 15 с, тело ответа обрезается до 4 КБ, редиректы не выполняются, таблица попыток, ретраи через TTL-очереди (5 с, 5 мин, 30 мин, 2 ч, 5 ч, 10 ч)
  с jitter, DLQ и статус `failed` после последней попытки, автоотключение endpoint после N подряд проваленных сообщений, ручной повтор
  `POST /v1/deliveries/:id/retry`. `ack` только после коммита попытки. Решения: [ADR 0004](docs/adr/0004-retry-jitter-and-delivery-guarantees.md).
- **Общее.** Ошибки в формате problem+json (RFC 9457), курсорная пагинация, OpenAPI 3.1 из zod-схем (`GET /openapi.json`),
  TypeScript-хелпер проверки подписи в `packages/sdk`, миграции для всей схемы (откат проверяется в CI),
  [ADR 0001](docs/adr/0001-sql-migrations-with-node-pg-migrate.md).
- **Каркас (M1).** monorepo на npm workspaces, `docker-compose.yml` (postgres:17, redis:7, rabbitmq:3.13, api, worker, dashboard, миграции),
  CI в GitHub Actions: lint, формат, typecheck, unit-тесты, интеграционный job с Postgres, Redis и RabbitMQ и job со сборкой compose.

### Тесты (числа из последнего прогона CI)

- **75 unit-тестов** (Vitest): подпись и проверка, шифрование, расписание ретраев и jitter, чтение ответа с обрезкой, `ack` потребителя,
  RBAC-матрица, токены и ключи, пагинация, problem+json, OpenAPI, конфигурация, топология очередей.
- **123 интеграционных теста** на настоящих PostgreSQL и RabbitMQ: матрица ролей, изоляция организаций (чужой ресурс отдаёт 404),
  идемпотентность (в том числе 20 параллельных запросов с одним ключом), атомарность сообщения и outbox, 50 параллельных relay (каждая строка
  публикуется ровно один раз), «брокер лежит, событие принято, брокер вернулся, событие опубликовано» (TCP-прокси перед брокером),
  подпись, проверяемая SDK, ретраи до `failed` и DLQ, автоотключение endpoint, ручной повтор, воркер, убитый `SIGKILL` посреди доставки.
- Playwright E2E и нагрузочные замеры появятся вместе с дашбордом и в M7.

## Как это устроено

```
 клиент ─POST /v1/apps/:app/messages─▶ api (Fastify)
                                        │  одна транзакция: message + deliveries + outbox
                                        ▼
                                   PostgreSQL ◀──────────────────────────────┐
                                        │  relay: FOR UPDATE SKIP LOCKED     │ attempts,
                                        ▼  publisher confirms                │ статус доставки,
                                    RabbitMQ: delivery.q                     │ здоровье endpoint
                                        │                                    │
                                        ▼                                    │
                                   worker: подпись · POST · запись попытки ──┘
                                        │ ошибка                 │ успех
                                        ▼                        ▼
                      delivery.retry.{5s…10h} (TTL+DLX)       ack
                        │ после TTL → delivery.q
                        │ после последней попытки
                        ▼
                      dead.q + status = failed
```

Очереди: одна direct-exchange `hookflow`; `delivery.q`, шесть очередей `delivery.retry.{5s,5m,30m,2h,5h,10h}` без потребителей (у каждой свой TTL, по истечении
сообщение возвращается в `delivery.q`) и `dead.q`. Ретраи через TTL вместо `setTimeout` в воркере нужны, чтобы перезапуск воркера не терял расписание.

Гарантии: at-least-once. Событие, принятое с ответом 201, не теряется ни при падении брокера, ни при падении воркера; получатель может увидеть
запрос дважды и отсекает дубль по `webhook-id` (он равен id сообщения во всех попытках).

## API

Полная схема: `GET /openapi.json`. Аутентификация: cookie `hf_session` (после `POST /v1/auth/login`) или заголовок `Authorization: Bearer hfk_...`.

```
POST /v1/auth/signup | login | logout        GET /v1/auth/me
GET/POST /v1/members      PATCH/DELETE /v1/members/:userId
GET/POST /v1/api-keys     DELETE /v1/api-keys/:id          GET /v1/audit-log
POST/GET /v1/apps         GET/PATCH/DELETE /v1/apps/:app   (:app это id или uid)
POST/GET /v1/apps/:app/endpoints    GET/PATCH/DELETE .../:endpoint    POST .../:endpoint/rotate-secret
POST/GET /v1/event-types
POST /v1/apps/:app/messages   (заголовок Idempotency-Key)   GET /v1/apps/:app/messages?status=&event_type=&cursor=
GET  /v1/messages/:msg        GET /v1/messages/:msg/attempts
POST /v1/deliveries/:id/retry
```

Права: `viewer` читает; `admin` ещё и меняет ресурсы, ключи и участников; `owner` ещё и управляет владельцами. API-ключ действует как `admin`,
но не может создавать ключи и управлять участниками.

## Как запустить

Нужны Docker и Node.js 22.

```bash
cp .env.example .env
docker compose up --build
```

- API: http://localhost:3000/healthz, схема http://localhost:3000/openapi.json
- Dashboard: http://localhost:3001 (пока одна страница со статусом API)
- RabbitMQ UI: http://localhost:15672 (логин и пароль из `.env`)

Ключ шифрования секретов `ENCRYPTION_KEY` в `.env.example` публичный и годится только для разработки. Свой: `openssl rand -base64 32`.

Разработка без Docker для самих приложений (инфраструктура всё равно из compose):

```bash
docker compose up -d postgres redis rabbitmq
npm ci
npm run migrate:up         # нужен DATABASE_URL из .env.example
npm run dev -w @hookflow/api
npm run dev -w @hookflow/worker
```

Проверки:

```bash
npm run lint && npm run format:check && npm run typecheck && npm test
npm run build && npm run test:integration   # нужны Postgres, RabbitMQ, применённые миграции и переменные из .env.example
```

Попробовать руками (после `docker compose up`):

```bash
curl -c jar -X POST localhost:3000/v1/auth/signup -H 'content-type: application/json' \
  -d '{"email":"me@example.com","password":"correct-horse-battery","orgName":"Acme"}'
curl -b jar -X POST localhost:3000/v1/apps -H 'content-type: application/json' -d '{"name":"Acme Corp","uid":"acme"}'
curl -b jar -X POST localhost:3000/v1/event-types -H 'content-type: application/json' -d '{"name":"user.created"}'
curl -b jar -X POST localhost:3000/v1/apps/acme/endpoints -H 'content-type: application/json' -d '{"url":"https://example.com/hook"}'
curl -b jar -X POST localhost:3000/v1/apps/acme/messages -H 'content-type: application/json' \
  -H 'idempotency-key: demo-1' -d '{"event_type":"user.created","payload":{"id":1}}'
```

## Чем отличается от ragemp-discord-bridge

[ragemp-discord-bridge](https://github.com/ChevvyOkK/ragemp-discord-bridge) тоже ходит через RabbitMQ и уже показывает идемпотентные
обработчики, DLQ и повторы. HookFlow не повторяет это, а добавляет другое: transactional outbox на PostgreSQL, исходящую HTTP-доставку
с HMAC-подписью, расписание ретраев через TTL+DLX, мультиарендность с изоляцией организаций, а дальше защиту от SSRF и дашборд.

## Структура

```
apps/api         Fastify API (маршруты, репозитории с обязательным orgId)
apps/worker      потребитель delivery.q и outbox-relay
apps/dashboard   Next.js: вход, организации, приложения, endpoints, сообщения, попытки, графики (M5)
packages/core    общий код api и worker: топология, relay, шифрование секретов, расписание ретраев
packages/sdk     подпись и проверка webhooks (TypeScript)
packages/db      SQL-миграции
test/            интеграционные тесты (запускаются в CI)
docs/adr         архитектурные решения; docs/review-M*.md разборы по вехам
```
