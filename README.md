# HookFlow

Платформа надёжной доставки webhooks: приложение шлёт событие в API, HookFlow подписывает его, доставляет на endpoints
клиентов, повторяет при сбоях и показывает историю попыток. Идея знакома по Svix и Hookdeck, но это учебный проект, и
по масштабу он честно не конкурирует с ними.

## Текущее состояние: M1 из 7 (каркас)

Продукта пока нет. Есть фундамент, на который M2–M7 будут добавлять функциональность. Полное ТЗ и список вех лежат у автора.

Что готово:

- monorepo на npm workspaces: `apps/api`, `apps/worker`, `apps/dashboard`, `packages/db`;
- `api` (Fastify, TypeScript): `GET /healthz` проверяет PostgreSQL, Redis и RabbitMQ, отвечает 200 или 503 с разбивкой по зависимостям;
  конфигурация из env проверяется zod, логи структурированные (pino);
- `worker`: подключается к PostgreSQL и RabbitMQ, объявляет топологию очередей и корректно завершается по SIGTERM.
  **Логики доставки ещё нет**, она появится в M4;
- `dashboard` (Next.js, App Router): одна страница, которая запрашивает `/healthz` у API;
- `packages/db`: миграции для **всей** схемы MVP (12 таблиц, ограничения, индексы, в том числе частичный индекс по непубликованным
  строкам outbox), откат проверяется в CI. Выбор инструмента: [ADR 0001](docs/adr/0001-sql-migrations-with-node-pg-migrate.md);
- `docker-compose.yml`: postgres:17, redis:7, rabbitmq:3.13-management, api, worker, dashboard и одноразовый контейнер миграций;
- CI (GitHub Actions): ESLint, Prettier, typecheck, unit-тесты (Vitest), интеграционный job с сервисами Postgres/Redis/RabbitMQ
  (миграции up/down/up, проверка ограничений, топологии очередей, TTL+DLX, `/healthz`, SIGTERM воркера) и job со сборкой и запуском compose.

Чего ещё нет: организаций, сессий, API-ключей, приёма сообщений, outbox-relay, доставки, подписей, ретраев, SSRF-защиты, графиков,
нагрузочных замеров. Ничего из этого здесь не заявлено как работающее.

## Топология очередей

Одна direct-exchange `hookflow`:

- `delivery.q` принимает задания на доставку; отклонённые сообщения уходят в `dead.q`;
- `delivery.retry.{5s,5m,30m,2h,5h,10h}` без потребителей, у каждой свой TTL; по истечении сообщение через DLX возвращается в `delivery.q`;
- `dead.q` для исчерпавших попытки.

Ретрай через TTL-очереди вместо `setTimeout` в воркере нужен, чтобы перезапуск воркера не терял расписание.

## Как запустить

Нужны Docker и Node.js 22.

```bash
cp .env.example .env
docker compose up --build
```

- API: http://localhost:3000/healthz
- Dashboard: http://localhost:3001
- RabbitMQ UI: http://localhost:15672 (логин и пароль из `.env`)

Разработка без Docker для самих приложений (инфраструктура всё равно из compose):

```bash
docker compose up -d postgres redis rabbitmq
npm ci
npm run migrate:up         # нужен DATABASE_URL из .env.example
npm run dev -w @hookflow/api
```

Проверки:

```bash
npm run lint && npm run format:check && npm run typecheck && npm test
npm run test:integration   # нужны Postgres и RabbitMQ и применённые миграции
```

## Чем отличается от ragemp-discord-bridge

[ragemp-discord-bridge](https://github.com/ChevvyOkK/ragemp-discord-bridge) тоже ходит через RabbitMQ и уже показывает идемпотентные
обработчики, DLQ и повторы. HookFlow не повторяет это, а добавляет другое: transactional outbox на PostgreSQL, исходящую HTTP-доставку
с HMAC-подписью, расписание ретраев через TTL+DLX, защиту от SSRF, мультиарендность с изоляцией организаций и дашборд. Из всего
перечисленного в M1 есть только очереди и схема; остальное строится в следующих вехах.

## Структура

```
apps/api         Fastify API
apps/worker      потребитель очередей (доставка появится в M4)
apps/dashboard   Next.js
packages/db      SQL-миграции
test/            интеграционные тесты (CI)
docs/adr         архитектурные решения
```
