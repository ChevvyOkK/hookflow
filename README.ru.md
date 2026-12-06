[English](README.md) · Русский

# HookFlow

Платформа надёжной доставки webhooks: приложение шлёт событие в API, HookFlow подписывает его, доставляет на endpoints клиентов, повторяет
при сбоях и показывает историю попыток в дашборде. Идея знакома по Svix и Hookdeck, но это учебный проект, и по масштабу он честно не конкурирует с ними.

Все 7 вех из ТЗ выполнены, кроме публичного демо (см. [Known Limitations](#known-limitations)). Каждое число ниже взято из реального прогона CI.

## Содержание

[Скриншоты](#скриншоты) · [Архитектура](#архитектура) · [Схема базы](#схема-базы) · [API и OpenAPI](#api-и-openapi) · [Установка](#установка) · [Переменные окружения](#переменные-окружения) ·
[Тесты](#тесты) · [Бенчмарк](#бенчмарк) · [Engineering Decisions](#engineering-decisions) · [Known Limitations](#known-limitations) · [Roadmap](#roadmap) · [Структура](#структура)

## Скриншоты

Снимает Playwright в CI. Получатель отвечает `500` на первую доставку и `200` на автоматический повтор. Тест проверяет обе записи в истории и одинаковый `webhook-id`. Второе сообщение демонстрирует исчерпание попыток и ручной повтор.

Чтобы повторить сценарий, запустите стек с приложениями на хосте по инструкции в разделе [Установка](#установка), затем выполните `npm run test:e2e -- --grep "retries and manual retry"`. Скриншот `07-automatic-retry.png` показывает повтор через RabbitMQ с результатами `500` и `200`.

|                                                                    |                                                                |
| ------------------------------------------------------------------ | -------------------------------------------------------------- |
| ![Вход](docs/screenshots/01-login.png)                             | ![Приложения](docs/screenshots/02-applications.png)            |
| ![Endpoints](docs/screenshots/03-endpoints.png)                    | ![Сообщение с ошибкой](docs/screenshots/04-message-failed.png) |
| ![Сообщение доставлено](docs/screenshots/05-message-succeeded.png) | ![Графики](docs/screenshots/06-stats.png)                      |

Счётчик «7 попыток» на втором скриншоте: чтобы не ждать минуты между ретраями, тест переводит доставку на последнюю попытку напрямую в базе (как и интеграционные тесты воркера). Первые два запроса к получателю настоящие.

## Что внутри

- **Приём событий.** `POST /v1/apps/:app/messages` с `Idempotency-Key`: сообщение, доставки и строки outbox пишутся одной транзакцией. Если брокер лежит, событие всё равно принято и уходит после его возврата ([ADR 0003](docs/adr/0003-transactional-outbox-per-delivery.md)).
- **Доставка.** Подпись HMAC-SHA256 (`webhook-id`, `webhook-timestamp`, `webhook-signature`, по мотивам Standard Webhooks), таймаут 15 с, ответ обрезается до 4 КБ, редиректы не выполняются, ретраи через TTL-очереди RabbitMQ
  с jitter (5 с, 5 мин, 30 мин, 2 ч, 5 ч, 10 ч), DLQ, автоотключение мёртвого endpoint, ручной повтор ([ADR 0004](docs/adr/0004-retry-jitter-and-delivery-guarantees.md)). Гарантия: at-least-once, дубль отсекается получателем по `webhook-id`.
- **Мультиарендность.** Организации, роли `owner` / `admin` / `viewer`, сессии в httpOnly cookie, API-ключи (в базе только хеш), журнал аудита. Чужой ресурс отвечает 404 ([ADR 0002](docs/adr/0002-opaque-sessions-and-hashed-api-keys.md)).
- **Безопасность.** Защита от SSRF (проверка при создании, перед каждой доставкой и на самом соединении), rate limit в Redis, кэш API-ключей с мгновенным отзывом, секреты endpoints в AES-256-GCM. Модель угроз: [docs/security.md](docs/security.md).
- **Дашборд (Next.js).** Вход, переключение организаций, приложения, endpoints (создать, отключить, сменить секрет), сообщения с фильтрами и курсорной пагинацией, детали с попытками, ручной повтор, графики успешности и задержек ([ADR 0005](docs/adr/0005-dashboard-proxy-and-polling.md)).

## Архитектура

```
  браузер ──/api/*──▶ dashboard (Next.js, прокси) ──▶ api (Fastify)  ◀── rate limit, кэш ключей ── Redis
  клиент ───POST /v1/apps/:app/messages────────────────▶│
                                                         │  одна транзакция: message + deliveries + outbox
                                                         ▼
                                                    PostgreSQL ◀──────────────────────────────┐
                                                         │  relay: FOR UPDATE SKIP LOCKED     │ attempts,
                                                         ▼  publisher confirms                │ статус доставки,
                                                     RabbitMQ: delivery.q                     │ здоровье endpoint
                                                         │                                    │
                                                         ▼                                    │
                                   worker: проверка SSRF · подпись · POST · запись попытки ───┘
                                                         │ ошибка                 │ успех
                                                         ▼                        ▼
                                       delivery.retry.{5s…10h} (TTL+DLX)       ack
                                         │ после TTL → delivery.q
                                         │ после последней попытки
                                         ▼
                                       dead.q + status = failed
```

Очереди: одна direct-exchange `hookflow`; `delivery.q`, шесть очередей `delivery.retry.{5s,5m,30m,2h,5h,10h}` без потребителей (у каждой свой TTL, по истечении сообщение возвращается в `delivery.q`) и `dead.q`.
Ретраи через TTL вместо `setTimeout` в воркере нужны, чтобы перезапуск воркера не терял расписание.

Модульный монолит: два процесса (API и воркер) из одного репозитория, общий код в `packages/core`, схема в `packages/db`.

**Путь события.** API принимает запрос, пишет сообщение, доставки и outbox одной транзакцией и отвечает `201`. Relay берёт строки outbox, публикует `{deliveryId}` в `delivery.q` и помечает их опубликованными.
Воркер читает доставку, проверяет URL, подписывает и отправляет запрос, в одной транзакции пишет попытку и новый статус, и только после коммита публикует ретрай или dead letter и подтверждает сообщение.

## Схема базы

```mermaid
erDiagram
  organizations ||--o{ memberships : has
  users ||--o{ memberships : has
  users ||--o{ sessions : has
  organizations ||--o{ sessions : scopes
  organizations ||--o{ api_keys : owns
  organizations ||--o{ applications : owns
  organizations ||--o{ event_types : defines
  organizations ||--o{ audit_log : records
  applications ||--o{ endpoints : has
  applications ||--o{ messages : receives
  messages ||--o{ deliveries : "fans out to"
  endpoints ||--o{ deliveries : target
  deliveries ||--o{ outbox : "queued by"
  deliveries ||--o{ attempts : logs

  organizations {
    uuid id PK
    text name
  }
  users {
    uuid id PK
    citext email UK
    text password_hash
  }
  memberships {
    uuid org_id PK
    uuid user_id PK
    text role
  }
  sessions {
    bytea token_hash PK
    uuid user_id
    uuid org_id
    timestamptz expires_at
  }
  api_keys {
    uuid id PK
    uuid org_id
    text prefix UK
    bytea key_hash
    timestamptz revoked_at
  }
  applications {
    uuid id PK
    uuid org_id
    text uid
  }
  event_types {
    uuid org_id PK
    text name PK
    jsonb schema
  }
  endpoints {
    uuid id PK
    uuid app_id
    text url
    bytea secret
    text_array event_filter
    timestamptz disabled_at
    int rate_limit
    int consecutive_failures
  }
  messages {
    uuid id PK
    uuid app_id
    text event_type
    jsonb payload
    text idempotency_key
  }
  deliveries {
    uuid id PK
    uuid message_id
    uuid endpoint_id
    text status
    int attempt_count
  }
  outbox {
    bigserial id PK
    uuid message_id
    uuid delivery_id
    timestamptz published_at
  }
  attempts {
    bigserial id PK
    uuid delivery_id
    int duration_ms
    int response_status
    text response_body
    text error
  }
  audit_log {
    bigserial id PK
    uuid org_id
    uuid actor_id
    text action
  }
```

Ограничения живут в схеме: `CHECK` на роли, статус доставки, длины, `response_body <= 4096`, хеши ровно 32 байта; `UNIQUE (app_id, idempotency_key)` и `UNIQUE (message_id, endpoint_id)`; частичные индексы
`outbox WHERE published_at IS NULL` и `deliveries WHERE status = 'pending'`. `endpoints.secret` хранит шифртекст AES-256-GCM, `api_keys.key_hash` это SHA-256 секретной части ключа.
Миграции с откатом проверяются в CI (вверх, вниз до пустой схемы, снова вверх). Полные DDL: [packages/db/migrations](packages/db/migrations).

## API и OpenAPI

Схема OpenAPI 3.1 генерируется из zod-схем маршрутов: [docs/openapi.json](docs/openapi.json) (CI проверяет, что файл свежий), у запущенного API она же по `GET /openapi.json`.
Аутентификация: cookie `hf_session` (после `POST /v1/auth/login`) или `Authorization: Bearer hfk_...`. Ошибки: problem+json (RFC 9457). Списки: курсорная пагинация.

```
POST /v1/auth/signup | login | logout        GET /v1/auth/me
GET/POST /v1/auth/orgs      POST /v1/auth/switch-org
GET/POST /v1/members      PATCH/DELETE /v1/members/:userId
GET/POST /v1/api-keys     DELETE /v1/api-keys/:id          GET /v1/audit-log
POST/GET /v1/apps         GET/PATCH/DELETE /v1/apps/:app   (:app это id или uid)
GET  /v1/apps/:app/stats?hours=
POST/GET /v1/apps/:app/endpoints    GET/PATCH/DELETE .../:endpoint    POST .../:endpoint/rotate-secret
POST/GET /v1/event-types
POST /v1/apps/:app/messages   (заголовок Idempotency-Key)   GET /v1/apps/:app/messages?status=&event_type=&cursor=
GET  /v1/messages/:msg        GET /v1/messages/:msg/attempts
POST /v1/deliveries/:id/retry
```

Права: `viewer` читает; `admin` ещё и меняет ресурсы, ключи и участников; `owner` ещё и управляет владельцами. API-ключ действует как `admin`, но не может создавать ключи и управлять участниками.

Проверка подписи на стороне получателя: пакет `packages/sdk`, функция `verify(secret, headers, body)`. Формат `v1,base64(HMAC-SHA256(secret, "id.timestamp.body"))`, окно допуска по времени, несколько подписей через пробел (ротация секрета).

## Установка

Нужны Docker и Node.js 22.

```bash
git clone https://github.com/ChevvyOkK/hookflow && cd hookflow
cp .env.example .env
docker compose up --build        # postgres, redis, rabbitmq, миграции, api, worker, dashboard
# дашборд http://localhost:3001, API http://localhost:3000, RabbitMQ UI http://localhost:15672
```

Откройте дашборд, нажмите «Need an account? Sign up» и пройдите путь: зарегистрировать тип события, создать приложение, добавить endpoint, отправить тестовое сообщение.

**Важно про compose.** Образ запускается с `NODE_ENV=production`, а в этом режиме действует боевая политика SSRF: только `https://` и только публичные адреса. Приёмник на `http://localhost` в compose не заработает
(создание endpoint вернёт 422). Для опытов с локальным приёмником запустите приложения на хосте, а инфраструктуру возьмите из compose:

```bash
docker compose up -d postgres redis rabbitmq
npm ci && npm run build
npm run migrate:up                       # DATABASE_URL из .env.example
node apps/api/dist/main.js &             # переменные из .env.example, NODE_ENV не production
node apps/worker/dist/main.js &
PORT=3001 npm run start -w @hookflow/dashboard
```

### Управляемое демо ретрая

После запуска API и воркера на выделенном локальном стеке выполните:

```bash
npm run --silent demo:retry > retry-demo.json
```

Команда подключается к API на `127.0.0.1:3000`. Другой локальный порт можно задать через
`HOOKFLOW_DEMO_PORT`. Получатель запускается на loopback автоматически. Он проверяет HMAC, отвечает
`500` на первую доставку и `200` на повтор. Скрипт отправляет один и тот же запрос дважды, затем
проверяет идемпотентность, общий `webhook-id` и две записи в журнале API. По завершении временный
API-ключ отзывается, а получатель отключается. В JSON сохраняются только идентификатор события,
статусы, отметки времени, длительность и результат проверки подписей.

Для запуска нужен отдельный стенд в режиме разработки. Для портфолио используйте JSON как запись
реального прогона.

Сценарий руками через curl:

```bash
curl -c jar -X POST localhost:3000/v1/auth/signup -H 'content-type: application/json' \
  -d '{"email":"me@example.com","password":"correct-horse-battery","orgName":"Acme"}'
curl -b jar -X POST localhost:3000/v1/apps -H 'content-type: application/json' -d '{"name":"Acme Corp","uid":"acme"}'
curl -b jar -X POST localhost:3000/v1/event-types -H 'content-type: application/json' -d '{"name":"user.created"}'
curl -b jar -X POST localhost:3000/v1/apps/acme/endpoints -H 'content-type: application/json' -d '{"url":"https://example.com/hook"}'
curl -b jar -X POST localhost:3000/v1/apps/acme/messages -H 'content-type: application/json' \
  -H 'idempotency-key: demo-1' -d '{"event_type":"user.created","payload":{"id":1}}'
```

## Переменные окружения

Шаблон: [.env.example](.env.example). Приложения проверяют окружение при старте и называют все неверные переменные одним сообщением.

| Переменная                                     | Где         | По умолчанию            | Назначение                                                                                    |
| ---------------------------------------------- | ----------- | ----------------------- | --------------------------------------------------------------------------------------------- |
| `DATABASE_URL`, `RABBITMQ_URL`                 | api, worker | обязательны             | подключения                                                                                   |
| `REDIS_URL`                                    | api         | обязательна             | лимиты и кэш ключей (воркеру Redis не нужен)                                                  |
| `ENCRYPTION_KEY`                               | api, worker | обязательна             | 32 байта в base64 (`openssl rand -base64 32`), шифрует секреты endpoints                      |
| `NODE_ENV`                                     | api, worker | `development`           | `production`: только https и публичные адреса (SSRF); иначе разрешены http и loopback/private |
| `LOG_LEVEL`                                    | api, worker | `info`                  | уровень pino                                                                                  |
| `PORT`, `HOST`                                 | api         | `3000`, `0.0.0.0`       | адрес API                                                                                     |
| `COOKIE_SECURE`                                | api         | `false`                 | `true` за HTTPS                                                                               |
| `SESSION_TTL_HOURS`                            | api         | `168`                   | срок сессии                                                                                   |
| `RATE_LIMIT_IP_RPS`, `RATE_LIMIT_IP_BURST`     | api         | `50`, `100`             | token bucket на адрес клиента                                                                 |
| `RATE_LIMIT_KEY_RPS`, `RATE_LIMIT_KEY_BURST`   | api         | `100`, `200`            | token bucket на API-ключ                                                                      |
| `RATE_LIMIT_AUTH_RPS`, `RATE_LIMIT_AUTH_BURST` | api         | `0.5`, `10`             | вход и регистрация, на адрес                                                                  |
| `TRUST_PROXY`                                  | api         | `false`                 | брать адрес клиента из `X-Forwarded-For` (только за прокси)                                   |
| `API_KEY_CACHE_TTL_SECONDS`                    | api         | `60`                    | срок записи кэша API-ключей в Redis                                                           |
| `DELIVERY_TIMEOUT_MS`                          | worker      | `15000`                 | таймаут запроса к получателю                                                                  |
| `DELIVERY_CONCURRENCY`                         | worker      | `10`                    | доставок одновременно в одном воркере                                                         |
| `AUTO_DISABLE_THRESHOLD`                       | worker      | `5`                     | подряд проваленных сообщений за 24 ч до отключения endpoint                                   |
| `API_URL`                                      | dashboard   | `http://localhost:3000` | куда прокси дашборда пересылает `/api/*` (читается в рантайме)                                |

## SDK отправителя

`@hookflow/sdk` доступен в workspace после `npm run build`. Пример для серверного Node.js:

```ts
import { createHookFlowClient } from '@hookflow/sdk';

const apiKey = process.env.HOOKFLOW_API_KEY;
if (!apiKey) throw new Error('Set HOOKFLOW_API_KEY');
const hookflow = createHookFlowClient({ apiUrl: 'http://127.0.0.1:3000', apiKey });
const result = await hookflow.sendEvent({
  application: 'shop',
  eventType: 'invoice.paid',
  payload: { invoiceId: 'inv-42', amount: 1250 },
  idempotencyKey: 'invoice.paid:inv-42',
  signal: AbortSignal.timeout(5000),
});
console.log(result);
```

Создайте приложение и зарегистрируйте тип события перед отправкой. API-ключ берите из серверного
окружения. При неопределённом результате можно повторить запрос с тем же ключом и тем же событием.
`replayed` показывает повтор уже принятого события. Ошибки HTTP доступны через `HookFlowApiError`
с полями `status`, `requestId` и `retryAfter`.

## Связь между запросом и доставкой

API возвращает `x-request-id`. В журнале API запись `event accepted` связывает его с `messageId`.
Воркер записывает `delivery attempt recorded` с тем же `messageId`, идентификатором доставки,
номером попытки, HTTP-статусом и длительностью. У получателя `webhook-id` равен `messageId`.
Для подсчёта ошибок и распределения длительности используйте попытки из PostgreSQL или записи
воркера. Графики в дашборде читают агрегаты из PostgreSQL.

## Тесты

Числа из последнего зелёного прогона CI.

- **199 unit-тестов** (Vitest): подпись и проверка, шифрование, расписание ретраев и jitter, чтение ответа с обрезкой, `ack` потребителя, RBAC-матрица, токены и ключи, пагинация, problem+json, конфигурация, топология очередей,
  110 табличных кейсов SSRF (адреса, URL, DNS, rebinding), хук rate limit с ручными часами, кэш ключей и гонка отзыва, защищённый fetch на реальных сокетах.
- **150 интеграционных тестов** на настоящих PostgreSQL, RabbitMQ и Redis: матрица ролей, изоляция организаций (чужой ресурс отдаёт 404), идемпотентность (в том числе 20 параллельных запросов с одним ключом), атомарность сообщения и outbox,
  50 параллельных relay (без сбоя каждая строка публикуется один раз), переподключение издателя после обрыва уже работающего соединения с RabbitMQ, подпись, проверяемая SDK, ретраи до `failed` и DLQ, автоотключение endpoint, ручной повтор,
  воркер, убитый `SIGKILL` посреди доставки, переключение организаций, статистика, атомарность Redis token bucket (40 параллельных запросов, ровно 10 пропущено), мгновенный отзыв ключа, SSRF в API и в воркере.
- **2 E2E-сценария Playwright** (Chromium) против настоящего стека: вход, выход, приложение, endpoint с показом секрета, сообщение, `succeeded`, фильтр, получатель отвечает 500, видны два запроса (первый и ретрай), `failed`,
  ручной повтор, `succeeded`, графики; отдельно отключение endpoint, ротация секрета и переключение организаций.

Проверка переподключения сначала получает подтверждение публикации, затем разрывает TCP-соединение
через локальный прокси. API принимает следующее событие, запись остаётся неопубликованной в PostgreSQL,
а после восстановления связи тот же издатель доставляет её в RabbitMQ. Отдельный сценарий останавливает
воркер посреди HTTP-запроса и проверяет повторную доставку с прежним `webhook-id`.

```bash
npm run lint && npm run format:check && npm run typecheck && npm test      # unit
npm run build && npm run test:integration                                   # нужны Postgres, RabbitMQ, Redis, миграции, переменные из .env.example
npm run test:e2e                                                            # нужен запущенный стек (см. «Установка») и npx playwright install chromium
```

CI (GitHub Actions) состоит из пяти заданий: lint, формат, typecheck и unit; интеграционные тесты (плюс откат миграций, свежесть OpenAPI и smoke-запуск API и воркера); E2E; нагрузочный замер; сборка compose.

## Бенчмарк

Замер выполняет `npm run bench` ([bench/run.ts](bench/run.ts)) в задании CI «Load measurement» (прогон [46776968131](https://github.com/ChevvyOkK/hookflow/actions/runs/46776968131), дата 2026-12-02).
Сырые данные: [docs/benchmark/results.json](docs/benchmark/results.json), загрузка CPU во время замера: [docs/benchmark/cpu.log](docs/benchmark/cpu.log).

**Железо** (печатает сам скрипт): AMD EPYC 7763 64-Core Processor, 4 логических CPU, 15.6 ГиБ ОЗУ, linux 7.0.0-1020-azure, Node v22.23.5; GitHub-hosted runner `ubuntu-latest`.
**Все компоненты на одной машине:** API (один процесс), воркер (один процесс, `DELIVERY_CONCURRENCY=50`), приёмник, генератор нагрузки, Postgres 17, RabbitMQ 3.13 и Redis 7 (контейнеры сервисов GitHub Actions с настройками по умолчанию).
Лимиты API и IP подняты до 100000 запросов в секунду, иначе при такой скорости API (правильно) отвечал бы 429.

**Методика.** Скрипт создаёт через публичное API пользователя, тип события, приложение, API-ключ и один endpoint на собственный приёмник (`127.0.0.1`, отвечает 200 сразу и ставит метку времени на каждый приход).
После прогрева (200 сообщений, не учитываются) идут четыре ступени с **открытой** нагрузкой: заданная скорость `POST /v1/apps/:app/messages` в течение 15 с, независимо от того, успевает ли сервер отвечать
(не более 2000 запросов в полёте, остальное считается неотправленным). После каждой ступени скрипт ждёт, пока приёмник получит все принятые сообщения. Полезная нагрузка около 230 байт, один endpoint на сообщение.
«Принято → доставлено» это время от получения клиентом ответа `201` до прихода запроса на приёмник (часы одного процесса).

| Целевая скорость, сообщений/с | Принято, сообщений/с | Принято сообщений                                 | Ответ API p50 / p95 / p99, мс | Доставлено, сообщений/с | Принято → доставлено p50 / p95 / p99, мс | Доставлено             |
| ----------------------------- | -------------------- | ------------------------------------------------- | ----------------------------- | ----------------------- | ---------------------------------------- | ---------------------- |
| 100                           | 99.9                 | 1500 из 1500                                      | 5 / 10.5 / 15                 | 99.9                    | 100.2 / 195.9 / 202.6                    | 1500 из 1500, дублей 0 |
| 250                           | 249.9                | 3750 из 3750                                      | 7.8 / 23 / 45.3               | 247                     | 97.3 / 259.1 / 305.3                     | 3750 из 3750, дублей 0 |
| 500                           | 340.9                | 7151 из 7500 (не отправлено из-за очереди: 349)   | 3752.9 / 5956.9 / 5982.3      | 267                     | 6273.8 / 8412 / 8456.4                   | 7151 из 7151, дублей 0 |
| 1000                          | 332.3                | 7011 из 15000 (не отправлено из-за очереди: 7989) | 5818.8 / 6520 / 6554.5        | 252.3                   | 7928.6 / 11388.4 / 11617.3               | 7011 из 7011, дублей 0 |

**Что видно.**

- На ступенях 100 и 250 сообщений в секунду сервис держит заданную скорость без накопления очереди: ответ API в пределах десятков миллисекунд, а «принято → доставлено» p99 около 200–300 мс.
- Медиана «принято → доставлено» около 100 мс при малой нагрузке это не стоимость обработки, а пауза опроса outbox: relay спит 200 мс, когда outbox пуст (`idleMs = 200` в `packages/core/src/relay.ts`), и сообщение ждёт в среднем половину этого окна (диапазон 0–200 мс совпадает с p50 ≈ 100 и p99 ≈ 200 мс).
- Начиная со ступени 500 сообщений в секунду сервис насыщается: принято меньше заданного, ответ API растёт до секунд, доставка отстаёт ещё сильнее. Потеряно ничего не было: все принятые сообщения доставлены, дублей нет.
- Во время насыщенных ступеней (по `cpu.log`) контейнер Postgres занимал около 2 из 4 vCPU (180–225 %), процессы API и воркера держались около 30–50 % одного ядра каждый. Это наблюдение о загрузке, а не доказательство: где именно потолок (фиксация транзакций, число соединений, relay), нужно
  профилировать отдельно (см. Roadmap).
- Цель из ТЗ, 1000 сообщений в секунду на приёме, **не достигнута**: на этой машине принималось около 332.3 в секунду при заданных 1000.
- Результаты зависят от машины. Предыдущий прогон того же задания на другом процессоре (AMD EPYC 9V74) на ступени 500 принял 482 сообщения в секунду против 340.9 здесь; поэтому устойчивой для этого стенда названа ступень 250, а не 500.

### После M8: relay с LISTEN/NOTIFY

Таблица выше снята **до** M8. Ниже сравнение на одном раннере, ступени 100 и 250 сообщений в секунду, три прогона на каждую сторону вперемешку (до, после, до, после, ...). Медиана по трём прогонам, мс,
«принято → доставлено» (AMD EPYC 9V74, 4 vCPU, `ubuntu-latest`, прогон [47650812504](https://github.com/ChevvyOkK/hookflow/actions/runs/47650812504)):

| Ступень, сообщений/с | До: p50 / p95 / p99   | После: p50 / p95 / p99 |
| -------------------- | --------------------- | ---------------------- |
| 100                  | 103.4 / 198.4 / 218.1 | 2.1 / 19.7 / 111.3     |
| 250                  | 96.8 / 197 / 225.4    | 2.7 / 44.1 / 112.8     |

Медиана упала на порядок и стабильно; хвосты лучше, но с большим разбросом между прогонами (в одном прогоне «после» p99 был 271 мс). Сырые данные, методика и все прогоны: [docs/benchmark/README.md](docs/benchmark/README.md). Потолок приёма после правки не перемерялся.

## Engineering Decisions

| Решение                                                               | Почему                                                                                                | Где                                                               |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Transactional outbox, одна строка на доставку                         | Нельзя принять событие и потерять публикацию; relay с `SKIP LOCKED` масштабируется горизонтально      | [ADR 0003](docs/adr/0003-transactional-outbox-per-delivery.md)    |
| Relay просыпается по `LISTEN/NOTIFY`, опрос 1,5 с остаётся запасным   | Медиана «принято → доставлено» около 100 мс → 2–3 мс; уведомления не хранятся, поэтому опрос не убран | [ADR 0007](docs/adr/0007-listen-notify-relay-wakeup.md)           |
| Ретраи через TTL-очереди и DLX, jitter через `expiration`             | Расписание переживает перезапуск воркера; цена: head-of-line задержка до ширины jitter                | [ADR 0004](docs/adr/0004-retry-jitter-and-delivery-guarantees.md) |
| `ack` после `COMMIT` попытки                                          | Убитый воркер не теряет доставку; цена: возможный дубль, поэтому `webhook-id`                         | [ADR 0004](docs/adr/0004-retry-jitter-and-delivery-guarantees.md) |
| Непрозрачные сессии и хеши ключей, а не JWT                           | Мгновенный отзыв, роль берётся из базы на каждом запросе                                              | [ADR 0002](docs/adr/0002-opaque-sessions-and-hashed-api-keys.md)  |
| SQL-миграции, а не ORM-синхронизация                                  | Откат проверяется в CI, схема с `CHECK` и частичными индексами                                        | [ADR 0001](docs/adr/0001-sql-migrations-with-node-pg-migrate.md)  |
| Прокси дашборда и опрос вместо CORS и WebSocket                       | Один origin, обычный `fetch`, ничего не держит состояние на сервере                                   | [ADR 0005](docs/adr/0005-dashboard-proxy-and-polling.md)          |
| Token bucket в Redis (Lua), fail-open; кэш ключей с надгробием        | Атомарность между экземплярами; Redis это оптимизация, а не источник правды                           | [ADR 0006](docs/adr/0006-redis-limits-and-key-cache.md)           |
| SSRF: проверка в API, перед доставкой и на соединении, без редиректов | Закрывает DNS rebinding: проверенный адрес и есть адрес соединения                                    | [docs/security.md](docs/security.md)                              |
| Модульный монолит                                                     | Один разработчик, общая схема; границы между процессами уже есть                                      | [docs/interview-notes.md](docs/interview-notes.md)                |
| 7 попыток вместо «6» из ТЗ                                            | Первая попытка плюс шесть ретраев по расписанию из ТЗ                                                 | [ADR 0004](docs/adr/0004-retry-jitter-and-delivery-guarantees.md) |

Разборы по вехам с вопросами для самопроверки: [docs/review-M1.md](docs/review-M1.md) … [docs/review-M8.md](docs/review-M8.md). Ответы на вопросы собеседования: [docs/interview-notes.md](docs/interview-notes.md).

## Known Limitations

Всё ниже проверено по коду; названо здесь, чтобы не пришлось угадывать.

- **Лимит доставок в секунду на endpoint не применяется.** Поле `rate_limit` принимается и хранится, воркер его игнорирует. Нет и лимита одновременных запросов на endpoint: медленный получатель занимает слоты воркера.
- **Потолок производительности.** На замере выше (4 vCPU, всё на одной машине) без накопления очереди держится ступень 250 сообщений в секунду; на 500 и 1000 принято около 340.9 и 332.3 в секунду, а задержка растёт до секунд. Цель из ТЗ (1000 в секунду) **не достигнута**; причина не установлена профилированием.
- **Relay просыпается по `LISTEN/NOTIFY`, но запасной опрос остаётся.** Уведомления не хранятся: потерянное (слушатель переподключается) подбирается догоняющим проходом и опросом раз в 1,5 с, так что в худшем случае задержка равна этому интервалу. С одним слушателем на воркер много relay будят друг друга зря ([ADR 0007](docs/adr/0007-listen-notify-relay-wakeup.md)). Не работает через pgbouncer в режиме transaction pooling.
- **Нет политики хранения.** Таблицы `outbox`, `attempts`, `messages` растут без чистки и партиционирования.
- **Наблюдаемость.** Здоровье видно через `/healthz`, история задержек и ошибок доступна в PostgreSQL, pino и дашборде. Для централизованного сбора и распределённых трейсов потребуется внешняя инфраструктура.
- **Изоляция организаций держится на коде и тестах**, а не на row-level security Postgres.
- **Один ключ шифрования без версий**: смена `ENCRYPTION_KEY` требует перешифровки секретов.
- **SSRF проверяет адрес, но не порт**; keep-alive соединения переиспользуются без повторной проверки до 10 с. Воркеру нужна egress-фильтрация на уровне сети (подробности в [docs/security.md](docs/security.md)).
- **Redis fail-open**: пока он недоступен, лимиты не действуют. `TRUST_PROXY` нельзя включать, если порт API доступен напрямую (в compose он опубликован).
- **Дашборд**: нет страниц управления участниками, API-ключами и журналом аудита (в API они есть); URL и фильтр endpoint не редактируются в интерфейсе; нет CSP и CSRF-токена (опора на `SameSite=Lax`); обновление опросом раз в 2 с.
- **At-least-once.** Получатель может увидеть дубль (воркер убит после ответа получателя и до записи попытки); дедупликация по `webhook-id` лежит на получателе.
- **Нет публичного демо.** В ТЗ оно условное (бесплатный хостинг Postgres и RabbitMQ), здесь не развёрнуто; воспроизводится одной командой `docker compose up` и скриншотами выше.
- Порог автоотключения endpoint общий для всех (переменная окружения), а не настраивается на endpoint.

## Roadmap

1. Применять `rate_limit` endpoint в воркере через Redis token bucket и ограничить число одновременных запросов на endpoint (задача из [docs/review-M6.md](docs/review-M6.md)).
2. ~~Будить relay через `LISTEN/NOTIFY`~~: сделано в M8 ([ADR 0007](docs/adr/0007-listen-notify-relay-wakeup.md)), замер до и после ниже.
3. Метрики (лаг outbox, длина очередей, доля успеха) и трассировка OpenTelemetry через API, очередь и воркер.
4. Чистка и партиционирование `outbox` и `attempts`.
5. Версионирование ключа шифрования и ротация; row-level security.
6. Интерфейс участников, API-ключей и аудита; CSP.
7. Публичное демо (Neon и CloudAMQP) и профилирование потолка приёма: измерить, где именно он упирается (сейчас есть только наблюдение по загрузке CPU).

Вехи ТЗ: M1 каркас, M2 организации и сессии, M3 приём и outbox, M4 воркер и ретраи, M5 дашборд, M6 безопасность, M7 замеры, документация и скриншоты. Все выполнены; публичное демо из M7 не развёрнуто.

## Чем отличается от ragemp-discord-bridge

[ragemp-discord-bridge](https://github.com/ChevvyOkK/ragemp-discord-bridge) тоже ходит через RabbitMQ и уже показывает идемпотентные обработчики, DLQ и повторы. HookFlow не повторяет это, а добавляет другое:
transactional outbox на PostgreSQL, исходящую HTTP-доставку с HMAC-подписью, расписание ретраев через TTL+DLX, мультиарендность с изоляцией организаций, защиту от SSRF и дашборд.

## Структура

```
apps/api         Fastify API (маршруты, репозитории с обязательным orgId, rate limit, кэш ключей)
apps/worker      потребитель delivery.q, outbox-relay, защищённый fetch
apps/dashboard   Next.js: вход, организации, приложения, endpoints, сообщения, попытки, графики
packages/core    общий код api и worker: топология, relay, шифрование секретов, расписание ретраев, SSRF
packages/sdk     подпись и проверка webhooks (TypeScript)
packages/db      SQL-миграции
test/            интеграционные тесты (запускаются в CI)
e2e/             сценарии Playwright
bench/           нагрузочный замер (npm run bench)
docs/            adr/, review-M*.md, security.md, interview-notes.md, openapi.json, screenshots/
```
