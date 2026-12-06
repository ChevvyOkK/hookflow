English · [Русский](README.ru.md)

# HookFlow

A reliable webhook delivery platform. An application posts an event to the API, HookFlow signs it, delivers it to the customer's endpoints, retries on failure, and shows the attempt history in a dashboard. The idea is familiar from Svix and Hookdeck, but this is a learning project and it does not compete with them in scale.

All 7 milestones of the spec are done, except the public demo (see [Known Limitations](#known-limitations)). Every number below comes from a real CI run.

The documents under `docs/` (ADRs, milestone reviews, security notes, interview notes) are written in Russian.

## Contents

[Screenshots](#screenshots) · [Architecture](#architecture) · [Database schema](#database-schema) · [API and OpenAPI](#api-and-openapi) · [Setup](#setup) · [Environment variables](#environment-variables) ·
[Tests](#tests) · [Benchmark](#benchmark) · [Engineering Decisions](#engineering-decisions) · [Known Limitations](#known-limitations) · [Roadmap](#roadmap) · [Layout](#layout)

## Screenshots

Taken by Playwright in CI. The receiver answers `500` to the first delivery and `200` to the automatic retry. The test checks both history entries and the identical `webhook-id`. The second message shows exhausted attempts and a manual retry.

To repeat the scenario, start the stack with the applications on the host as described in [Setup](#setup), then run `npm run test:e2e -- --grep "retries and manual retry"`. The screenshot `07-automatic-retry.png` shows a retry through RabbitMQ with results `500` and `200`.

|                                                                 |                                                           |
| --------------------------------------------------------------- | --------------------------------------------------------- |
| ![Login](docs/screenshots/01-login.png)                         | ![Applications](docs/screenshots/02-applications.png)     |
| ![Endpoints](docs/screenshots/03-endpoints.png)                 | ![Failed message](docs/screenshots/04-message-failed.png) |
| ![Delivered message](docs/screenshots/05-message-succeeded.png) | ![Charts](docs/screenshots/06-stats.png)                  |

The "7 attempts" counter in the second screenshot: to avoid waiting minutes between retries, the test moves the delivery to its last attempt directly in the database (as the worker integration tests do). The first two requests to the receiver are real.

## What is inside

- **Event intake.** `POST /v1/apps/:app/messages` with `Idempotency-Key`: the message, the deliveries and the outbox rows are written in one transaction. If the broker is down, the event is still accepted and goes out when the broker returns ([ADR 0003](docs/adr/0003-transactional-outbox-per-delivery.md)).
- **Delivery.** HMAC-SHA256 signature (`webhook-id`, `webhook-timestamp`, `webhook-signature`, modeled on Standard Webhooks), 15 s timeout, response truncated to 4 KB, no redirects, retries through RabbitMQ TTL queues
  with jitter (5 s, 5 min, 30 min, 2 h, 5 h, 10 h), DLQ, automatic disabling of a dead endpoint, manual retry ([ADR 0004](docs/adr/0004-retry-jitter-and-delivery-guarantees.md)). Guarantee: at-least-once; the receiver drops duplicates by `webhook-id`.
- **Multi-tenancy.** Organizations, roles `owner` / `admin` / `viewer`, sessions in an httpOnly cookie, API keys (only the hash is stored), an audit log. Another tenant's resource returns 404 ([ADR 0002](docs/adr/0002-opaque-sessions-and-hashed-api-keys.md)).
- **Security.** SSRF protection (checked at creation, before every delivery and on the connection itself), Redis rate limit, API key cache with instant revocation, endpoint secrets in AES-256-GCM. Threat model: [docs/security.md](docs/security.md) (in Russian).
- **Dashboard (Next.js).** Login, organization switching, applications, endpoints (create, disable, rotate secret), messages with filters and cursor pagination, details with attempts, manual retry, success-rate and latency charts ([ADR 0005](docs/adr/0005-dashboard-proxy-and-polling.md)).

## Architecture

```
  browser ──/api/*──▶ dashboard (Next.js, proxy) ──▶ api (Fastify)  ◀── rate limit, key cache ── Redis
  client ───POST /v1/apps/:app/messages────────────────▶│
                                                         │  one transaction: message + deliveries + outbox
                                                         ▼
                                                    PostgreSQL ◀──────────────────────────────┐
                                                         │  relay: FOR UPDATE SKIP LOCKED     │ attempts,
                                                         ▼  publisher confirms                │ delivery status,
                                                     RabbitMQ: delivery.q                     │ endpoint health
                                                         │                                    │
                                                         ▼                                    │
                                   worker: SSRF check · sign · POST · record attempt ─────────┘
                                                         │ failure                │ success
                                                         ▼                        ▼
                                       delivery.retry.{5s…10h} (TTL+DLX)       ack
                                         │ after TTL → delivery.q
                                         │ after the last attempt
                                         ▼
                                       dead.q + status = failed
```

Queues: one direct exchange `hookflow`; `delivery.q`, six queues `delivery.retry.{5s,5m,30m,2h,5h,10h}` with no consumers (each has its own TTL; when it expires the message goes back to `delivery.q`) and `dead.q`.
Retries through TTL instead of `setTimeout` in the worker are there so that a worker restart does not lose the schedule.

Modular monolith: two processes (API and worker) from one repository, shared code in `packages/core`, schema in `packages/db`.

**Event path.** The API accepts the request, writes the message, the deliveries and the outbox in one transaction, and answers `201`. The relay takes outbox rows, publishes `{deliveryId}` to `delivery.q` and marks them published.
The worker reads the delivery, checks the URL, signs and sends the request, writes the attempt and the new status in one transaction, and only after the commit publishes the retry or the dead letter and acknowledges the message.

## Database schema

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

Constraints live in the schema: `CHECK` on roles, delivery status, lengths, `response_body <= 4096`, hashes of exactly 32 bytes; `UNIQUE (app_id, idempotency_key)` and `UNIQUE (message_id, endpoint_id)`; partial indexes
`outbox WHERE published_at IS NULL` and `deliveries WHERE status = 'pending'`. `endpoints.secret` holds AES-256-GCM ciphertext, `api_keys.key_hash` is the SHA-256 of the secret part of the key.
Migrations with rollback are checked in CI (up, down to an empty schema, up again). Full DDL: [packages/db/migrations](packages/db/migrations).

## API and OpenAPI

The OpenAPI 3.1 schema is generated from the route zod schemas: [docs/openapi.json](docs/openapi.json) (CI checks that the file is fresh); a running API serves the same schema at `GET /openapi.json`.
Authentication: the `hf_session` cookie (after `POST /v1/auth/login`) or `Authorization: Bearer hfk_...`. Errors: problem+json (RFC 9457). Lists: cursor pagination.

```
POST /v1/auth/signup | login | logout        GET /v1/auth/me
GET/POST /v1/auth/orgs      POST /v1/auth/switch-org
GET/POST /v1/members      PATCH/DELETE /v1/members/:userId
GET/POST /v1/api-keys     DELETE /v1/api-keys/:id          GET /v1/audit-log
POST/GET /v1/apps         GET/PATCH/DELETE /v1/apps/:app   (:app is an id or a uid)
GET  /v1/apps/:app/stats?hours=
POST/GET /v1/apps/:app/endpoints    GET/PATCH/DELETE .../:endpoint    POST .../:endpoint/rotate-secret
POST/GET /v1/event-types
POST /v1/apps/:app/messages   (Idempotency-Key header)   GET /v1/apps/:app/messages?status=&event_type=&cursor=
GET  /v1/messages/:msg        GET /v1/messages/:msg/attempts
POST /v1/deliveries/:id/retry
```

Permissions: `viewer` reads; `admin` also changes resources, keys and members; `owner` also manages owners. An API key acts as `admin`, but cannot create keys or manage members.

Signature verification on the receiver side: the `packages/sdk` package, function `verify(secret, headers, body)`. The format is `v1,base64(HMAC-SHA256(secret, "id.timestamp.body"))`, with a timestamp tolerance window and several space-separated signatures (secret rotation).

## Setup

You need Docker and Node.js 22.

```bash
git clone https://github.com/ChevvyOkK/hookflow && cd hookflow
cp .env.example .env
docker compose up --build        # postgres, redis, rabbitmq, migrations, api, worker, dashboard
# dashboard http://localhost:3001, API http://localhost:3000, RabbitMQ UI http://localhost:15672
```

Open the dashboard, click "Need an account? Sign up" and walk through the flow: register an event type, create an application, add an endpoint, send a test message.

**Note on compose.** The image runs with `NODE_ENV=production`, and in that mode the production SSRF policy applies: only `https://` and only public addresses. A receiver on `http://localhost` will not work in compose
(creating the endpoint returns 422). To experiment with a local receiver, run the applications on the host and take the infrastructure from compose:

```bash
docker compose up -d postgres redis rabbitmq
npm ci && npm run build
npm run migrate:up                       # DATABASE_URL from .env.example
node apps/api/dist/main.js &             # variables from .env.example, NODE_ENV is not production
node apps/worker/dist/main.js &
PORT=3001 npm run start -w @hookflow/dashboard
```

### Guided retry demo

After starting the API and the worker on a dedicated local stack, run:

```bash
npm run --silent demo:retry > retry-demo.json
```

The command connects to the API at `127.0.0.1:3000`. Another local port can be set with
`HOOKFLOW_DEMO_PORT`. The receiver starts automatically on loopback. It checks the HMAC, answers
`500` to the first delivery and `200` to the retry. The script sends the same request twice, then
checks idempotency, the shared `webhook-id` and two entries in the API log. When it finishes, the temporary
API key is revoked and the receiver is shut down. The JSON keeps only the event id,
the statuses, timestamps, durations and the result of the signature checks.

The demo needs a separate stack in development mode. For the portfolio, use the JSON as a record
of a real run.

A manual walkthrough with curl:

```bash
curl -c jar -X POST localhost:3000/v1/auth/signup -H 'content-type: application/json' \
  -d '{"email":"me@example.com","password":"correct-horse-battery","orgName":"Acme"}'
curl -b jar -X POST localhost:3000/v1/apps -H 'content-type: application/json' -d '{"name":"Acme Corp","uid":"acme"}'
curl -b jar -X POST localhost:3000/v1/event-types -H 'content-type: application/json' -d '{"name":"user.created"}'
curl -b jar -X POST localhost:3000/v1/apps/acme/endpoints -H 'content-type: application/json' -d '{"url":"https://example.com/hook"}'
curl -b jar -X POST localhost:3000/v1/apps/acme/messages -H 'content-type: application/json' \
  -H 'idempotency-key: demo-1' -d '{"event_type":"user.created","payload":{"id":1}}'
```

## Environment variables

Template: [.env.example](.env.example). The applications validate the environment at startup and report all invalid variables in one message.

| Variable                                       | Where       | Default                 | Purpose                                                                                               |
| ---------------------------------------------- | ----------- | ----------------------- | ----------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`, `RABBITMQ_URL`                 | api, worker | required                | connections                                                                                           |
| `REDIS_URL`                                    | api         | required                | rate limits and key cache (the worker does not need Redis)                                            |
| `ENCRYPTION_KEY`                               | api, worker | required                | 32 bytes in base64 (`openssl rand -base64 32`), encrypts endpoint secrets                             |
| `NODE_ENV`                                     | api, worker | `development`           | `production`: https and public addresses only (SSRF); otherwise http and loopback/private are allowed |
| `LOG_LEVEL`                                    | api, worker | `info`                  | pino level                                                                                            |
| `PORT`, `HOST`                                 | api         | `3000`, `0.0.0.0`       | API address                                                                                           |
| `COOKIE_SECURE`                                | api         | `false`                 | `true` behind HTTPS                                                                                   |
| `SESSION_TTL_HOURS`                            | api         | `168`                   | session lifetime                                                                                      |
| `RATE_LIMIT_IP_RPS`, `RATE_LIMIT_IP_BURST`     | api         | `50`, `100`             | token bucket per client address                                                                       |
| `RATE_LIMIT_KEY_RPS`, `RATE_LIMIT_KEY_BURST`   | api         | `100`, `200`            | token bucket per API key                                                                              |
| `RATE_LIMIT_AUTH_RPS`, `RATE_LIMIT_AUTH_BURST` | api         | `0.5`, `10`             | login and signup, per address                                                                         |
| `TRUST_PROXY`                                  | api         | `false`                 | take the client address from `X-Forwarded-For` (only behind a proxy)                                  |
| `API_KEY_CACHE_TTL_SECONDS`                    | api         | `60`                    | lifetime of an API key cache entry in Redis                                                           |
| `DELIVERY_TIMEOUT_MS`                          | worker      | `15000`                 | timeout of a request to the receiver                                                                  |
| `DELIVERY_CONCURRENCY`                         | worker      | `10`                    | simultaneous deliveries in one worker                                                                 |
| `AUTO_DISABLE_THRESHOLD`                       | worker      | `5`                     | consecutive failed messages within 24 h before an endpoint is disabled                                |
| `API_URL`                                      | dashboard   | `http://localhost:3000` | where the dashboard proxy forwards `/api/*` (read at runtime)                                         |

## Sender SDK

`@hookflow/sdk` is available in the workspace after `npm run build`. A server-side Node.js example:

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

Create the application and register the event type before sending. Take the API key from the server
environment. If the outcome is unknown, the request can be repeated with the same key and the same event.
`replayed` shows a repeat of an event that was already accepted. HTTP errors are available through `HookFlowApiError`
with the fields `status`, `requestId` and `retryAfter`.

## Linking a request to a delivery

The API returns `x-request-id`. In the API log, the `event accepted` entry links it to `messageId`.
The worker writes `delivery attempt recorded` with the same `messageId`, the delivery id,
the attempt number, the HTTP status and the duration. At the receiver, `webhook-id` equals `messageId`.
To count errors and see the duration distribution, use the attempts in PostgreSQL or the worker log
entries. The dashboard charts read aggregates from PostgreSQL.

## Tests

Numbers from the last green CI run.

- **199 unit tests** (Vitest): signing and verification, encryption, retry schedule and jitter, response reading with truncation, consumer `ack`, RBAC matrix, tokens and keys, pagination, problem+json, configuration, queue topology,
  110 table-driven SSRF cases (addresses, URLs, DNS, rebinding), the rate limit hook with a manual clock, the key cache and the revocation race, the protected fetch on real sockets.
- **150 integration tests** on real PostgreSQL, RabbitMQ and Redis: role matrix, organization isolation (another tenant's resource returns 404), idempotency (including 20 parallel requests with one key), atomicity of message and outbox,
  50 parallel relays (with no failures, each row is published exactly once), publisher reconnect after an already established RabbitMQ connection is cut, signature checked by the SDK, retries up to `failed` and the DLQ, automatic endpoint disabling, manual retry,
  a worker killed with `SIGKILL` in the middle of a delivery, organization switching, statistics, atomicity of the Redis token bucket (40 parallel requests, exactly 10 allowed), instant key revocation, SSRF in the API and in the worker.
- **2 Playwright E2E scenarios** (Chromium) against a real stack: login, logout, application, endpoint with the secret shown, message, `succeeded`, filter, receiver answers 500, two requests visible (the first one and the retry), `failed`,
  manual retry, `succeeded`, charts; and separately endpoint disabling, secret rotation and organization switching.

The reconnect check first gets a publish confirmation, then breaks the TCP connection
through a local proxy. The API accepts the next event, the row stays unpublished in PostgreSQL,
and after the connection is restored the same publisher delivers it to RabbitMQ. A separate scenario stops
the worker in the middle of an HTTP request and checks the redelivery with the same `webhook-id`.

```bash
npm run lint && npm run format:check && npm run typecheck && npm test      # unit
npm run build && npm run test:integration                                   # needs Postgres, RabbitMQ, Redis, migrations, variables from .env.example
npm run test:e2e                                                            # needs a running stack (see "Setup") and npx playwright install chromium
```

CI (GitHub Actions) has five jobs: lint, format, typecheck and unit; integration tests (plus migration rollback, OpenAPI freshness and a smoke start of the API and the worker); E2E; load measurement; compose build.

## Benchmark

The measurement is run by `npm run bench` ([bench/run.ts](bench/run.ts)) in the CI job "Load measurement" (run [46776968131](https://github.com/ChevvyOkK/hookflow/actions/runs/46776968131), dated 2026-12-02).
Raw data: [docs/benchmark/results.json](docs/benchmark/results.json); CPU load during the measurement: [docs/benchmark/cpu.log](docs/benchmark/cpu.log).

**Hardware** (printed by the script itself): AMD EPYC 7763 64-Core Processor, 4 logical CPUs, 15.6 GiB RAM, linux 7.0.0-1020-azure, Node v22.23.5; GitHub-hosted runner `ubuntu-latest`.
**All components on one machine:** API (one process), worker (one process, `DELIVERY_CONCURRENCY=50`), receiver, load generator, Postgres 17, RabbitMQ 3.13 and Redis 7 (GitHub Actions service containers with default settings).
The API and IP limits are raised to 100000 requests per second, otherwise at this speed the API would (correctly) answer 429.

**Method.** Through the public API, the script creates a user, an event type, an application, an API key and one endpoint pointing at its own receiver (`127.0.0.1`, answers 200 at once and timestamps every arrival).
After a warm-up (200 messages, not counted) come four steps with **open-loop** load: a fixed rate of `POST /v1/apps/:app/messages` for 15 s, whether or not the server keeps up
(at most 2000 requests in flight, the rest count as not sent). After each step the script waits until the receiver has got every accepted message. The payload is about 230 bytes, one endpoint per message.
"Accepted → delivered" is the time from the client receiving the `201` response to the request arriving at the receiver (clock of a single process).

| Target rate, messages/s | Accepted, messages/s | Messages accepted                                  | API response p50 / p95 / p99, ms | Delivered, messages/s | Accepted → delivered p50 / p95 / p99, ms | Delivered                  |
| ----------------------- | -------------------- | -------------------------------------------------- | -------------------------------- | --------------------- | ---------------------------------------- | -------------------------- |
| 100                     | 99.9                 | 1500 of 1500                                       | 5 / 10.5 / 15                    | 99.9                  | 100.2 / 195.9 / 202.6                    | 1500 of 1500, duplicates 0 |
| 250                     | 249.9                | 3750 of 3750                                       | 7.8 / 23 / 45.3                  | 247                   | 97.3 / 259.1 / 305.3                     | 3750 of 3750, duplicates 0 |
| 500                     | 340.9                | 7151 of 7500 (not sent because of queueing: 349)   | 3752.9 / 5956.9 / 5982.3         | 267                   | 6273.8 / 8412 / 8456.4                   | 7151 of 7151, duplicates 0 |
| 1000                    | 332.3                | 7011 of 15000 (not sent because of queueing: 7989) | 5818.8 / 6520 / 6554.5           | 252.3                 | 7928.6 / 11388.4 / 11617.3               | 7011 of 7011, duplicates 0 |

**What the numbers show.**

- At the 100 and 250 messages per second steps the service holds the target rate without building a queue: the API response is within tens of milliseconds, and "accepted → delivered" p99 is about 200-300 ms.
- The median "accepted → delivered" of about 100 ms at low load is not the cost of processing but the outbox polling pause: the relay sleeps 200 ms when the outbox is empty (`idleMs = 200` in `packages/core/src/relay.ts`), and a message waits half of that window on average (the 0-200 ms range matches p50 ≈ 100 and p99 ≈ 200 ms).
- From the 500 messages per second step the service saturates: less is accepted than targeted, the API response grows to seconds, and delivery falls behind even more. Nothing was lost: every accepted message was delivered, with no duplicates.
- During the saturated steps (per `cpu.log`) the Postgres container used about 2 of 4 vCPUs (180-225 %), and the API and worker processes stayed at about 30-50 % of one core each. This is an observation about load, not proof: where exactly the ceiling is (transaction commit, connection count, relay) needs
  separate profiling (see Roadmap).
- The spec target, 1000 messages per second at intake, was **not reached**: on this machine about 332.3 per second were accepted at a target of 1000.
- Results depend on the machine. A previous run of the same job on a different processor (AMD EPYC 9V74) accepted 482 messages per second at the 500 step against 340.9 here; this is why the 250 step is named stable for this setup, not 500.

### After M8: relay with LISTEN/NOTIFY

The table above was taken **before** M8. Below is a comparison on one runner, at the 100 and 250 messages per second steps, three runs per side interleaved (before, after, before, after, ...). Median over three runs, ms,
"accepted → delivered" (AMD EPYC 9V74, 4 vCPUs, `ubuntu-latest`, run [47650812504](https://github.com/ChevvyOkK/hookflow/actions/runs/47650812504)):

| Step, messages/s | Before: p50 / p95 / p99 | After: p50 / p95 / p99 |
| ---------------- | ----------------------- | ---------------------- |
| 100              | 103.4 / 198.4 / 218.1   | 2.1 / 19.7 / 111.3     |
| 250              | 96.8 / 197 / 225.4      | 2.7 / 44.1 / 112.8     |

The median dropped by an order of magnitude and stays low; the tails are better but vary more between runs (in one "after" run p99 was 271 ms). Raw data, method and all runs: [docs/benchmark/README.md](docs/benchmark/README.md) (in Russian). The intake ceiling was not re-measured after the change.

## Engineering Decisions

The linked ADRs and notes are in Russian.

| Decision                                                                    | Why                                                                                                           | Where                                                             |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Transactional outbox, one row per delivery                                  | An event cannot be accepted and its publication lost; a relay with `SKIP LOCKED` scales horizontally          | [ADR 0003](docs/adr/0003-transactional-outbox-per-delivery.md)    |
| The relay wakes up on `LISTEN/NOTIFY`, 1.5 s polling stays as fallback      | Median "accepted → delivered" about 100 ms → 2-3 ms; notifications are not stored, so polling was not removed | [ADR 0007](docs/adr/0007-listen-notify-relay-wakeup.md)           |
| Retries through TTL queues and DLX, jitter through `expiration`             | The schedule survives a worker restart; cost: head-of-line delay up to the jitter width                       | [ADR 0004](docs/adr/0004-retry-jitter-and-delivery-guarantees.md) |
| `ack` after the attempt `COMMIT`                                            | A killed worker does not lose a delivery; cost: a possible duplicate, hence `webhook-id`                      | [ADR 0004](docs/adr/0004-retry-jitter-and-delivery-guarantees.md) |
| Opaque sessions and key hashes instead of JWT                               | Instant revocation, the role is read from the database on every request                                       | [ADR 0002](docs/adr/0002-opaque-sessions-and-hashed-api-keys.md)  |
| SQL migrations instead of ORM sync                                          | Rollback is checked in CI, schema with `CHECK` and partial indexes                                            | [ADR 0001](docs/adr/0001-sql-migrations-with-node-pg-migrate.md)  |
| Dashboard proxy and polling instead of CORS and WebSocket                   | One origin, plain `fetch`, nothing keeps state on the server                                                  | [ADR 0005](docs/adr/0005-dashboard-proxy-and-polling.md)          |
| Token bucket in Redis (Lua), fail-open; key cache with a tombstone          | Atomic across instances; Redis is an optimization, not the source of truth                                    | [ADR 0006](docs/adr/0006-redis-limits-and-key-cache.md)           |
| SSRF: check in the API, before delivery and on the connection, no redirects | Closes DNS rebinding: the checked address is the connection address                                           | [docs/security.md](docs/security.md)                              |
| Modular monolith                                                            | One developer, shared schema; the boundaries between processes already exist                                  | [docs/interview-notes.md](docs/interview-notes.md)                |
| 7 attempts instead of the spec's "6"                                        | The first attempt plus six retries on the schedule from the spec                                              | [ADR 0004](docs/adr/0004-retry-jitter-and-delivery-guarantees.md) |

Per-milestone reviews with self-check questions: [docs/review-M1.md](docs/review-M1.md) … [docs/review-M8.md](docs/review-M8.md). Answers to interview questions: [docs/interview-notes.md](docs/interview-notes.md).

## Known Limitations

Everything below was checked against the code; it is listed here so that nobody has to guess.

- **The per-endpoint delivery rate limit is not applied.** The `rate_limit` field is accepted and stored, and the worker ignores it. There is also no limit on concurrent requests per endpoint: a slow receiver occupies worker slots.
- **Performance ceiling.** On the measurement above (4 vCPUs, everything on one machine) the 250 messages per second step holds without a growing queue; at 500 and 1000 about 340.9 and 332.3 per second were accepted, and latency grows to seconds. The spec target (1000 per second) was **not reached**; the cause has not been established by profiling.
- **The relay wakes up on `LISTEN/NOTIFY`, but fallback polling remains.** Notifications are not stored: a lost one (the listener reconnects) is picked up by a catch-up pass and by polling every 1.5 s, so in the worst case the delay equals that interval. With one listener per worker, many relays wake each other up for nothing ([ADR 0007](docs/adr/0007-listen-notify-relay-wakeup.md)). It does not work through pgbouncer in transaction pooling mode.
- **No retention policy.** The `outbox`, `attempts` and `messages` tables grow with no cleanup or partitioning.
- **Observability.** Health is visible through `/healthz`; the history of latencies and errors is available in PostgreSQL, pino and the dashboard. Centralized collection and distributed traces would need external infrastructure.
- **Organization isolation rests on code and tests**, not on Postgres row-level security.
- **One encryption key, without versions**: changing `ENCRYPTION_KEY` requires re-encrypting the secrets.
- **SSRF checks the address but not the port**; keep-alive connections are reused for up to 10 s without a repeated check. The worker needs egress filtering at the network level (details in [docs/security.md](docs/security.md), in Russian).
- **Redis fail-open**: while it is unavailable, limits do not apply. `TRUST_PROXY` must not be enabled if the API port is reachable directly (in compose it is published).
- **Dashboard**: no pages for managing members, API keys and the audit log (the API has them); the endpoint URL and filter cannot be edited in the interface; no CSP and no CSRF token (relies on `SameSite=Lax`); updates by polling every 2 s.
- **At-least-once.** The receiver may see a duplicate (the worker is killed after the receiver answers and before the attempt is recorded); deduplication by `webhook-id` is the receiver's job.
- **No public demo.** In the spec it is conditional (free Postgres and RabbitMQ hosting) and it is not deployed here; it is reproducible with one `docker compose up` and the screenshots above.
- The endpoint auto-disable threshold is shared by all endpoints (an environment variable), not configured per endpoint.

## Roadmap

1. Apply the endpoint `rate_limit` in the worker through a Redis token bucket and limit concurrent requests per endpoint (a task from [docs/review-M6.md](docs/review-M6.md), in Russian).
2. ~~Wake the relay through `LISTEN/NOTIFY`~~: done in M8 ([ADR 0007](docs/adr/0007-listen-notify-relay-wakeup.md)); the before and after measurement is above.
3. Metrics (outbox lag, queue length, success rate) and OpenTelemetry tracing through the API, the queue and the worker.
4. Cleanup and partitioning of `outbox` and `attempts`.
5. Encryption key versioning and rotation; row-level security.
6. UI for members, API keys and audit; CSP.
7. A public demo (Neon and CloudAMQP) and profiling of the intake ceiling: measure where exactly it is limited (today there is only a CPU load observation).

Spec milestones: M1 skeleton, M2 organizations and sessions, M3 intake and outbox, M4 worker and retries, M5 dashboard, M6 security, M7 measurements, documentation and screenshots. All are done; the public demo from M7 is not deployed.

## How it differs from ragemp-discord-bridge

[ragemp-discord-bridge](https://github.com/ChevvyOkK/ragemp-discord-bridge) also goes through RabbitMQ and already shows idempotent handlers, a DLQ and retries. HookFlow does not repeat that and adds something else:
a transactional outbox on PostgreSQL, outbound HTTP delivery with an HMAC signature, a retry schedule through TTL+DLX, multi-tenancy with organization isolation, SSRF protection and a dashboard.

## Layout

```
apps/api         Fastify API (routes, repositories with a mandatory orgId, rate limit, key cache)
apps/worker      delivery.q consumer, outbox relay, protected fetch
apps/dashboard   Next.js: login, organizations, applications, endpoints, messages, attempts, charts
packages/core    code shared by api and worker: topology, relay, secret encryption, retry schedule, SSRF
packages/sdk     webhook signing and verification (TypeScript)
packages/db      SQL migrations
test/            integration tests (run in CI)
e2e/             Playwright scenarios
bench/           load measurement (npm run bench)
docs/            adr/, review-M*.md, security.md, interview-notes.md, openapi.json, screenshots/
```
