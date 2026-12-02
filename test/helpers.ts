import { randomUUID } from 'node:crypto';
import { createSsrfGuard, type SsrfGuard } from '@hookflow/core';
import { pino } from 'pino';
import pg from 'pg';
import type { ApiKeyCache } from '../apps/api/src/apiKeyCache.js';
import { buildApp } from '../apps/api/src/app.js';
import type { RateLimitOptions } from '../apps/api/src/rateLimitHook.js';
import { createPasswordHasher } from '../apps/api/src/security/passwords.js';

export const redisUrl = process.env.REDIS_URL ?? '';
export const databaseUrl = process.env.DATABASE_URL ?? '';
export const rabbitUrl = process.env.RABBITMQ_URL ?? '';

export const PASSWORD = 'correct-horse-battery';

export type TestApp = ReturnType<typeof buildApp>;

export interface TestEnv {
  app: TestApp;
  pool: pg.Pool;
  encryptionKey: Buffer;
  close(): Promise<void>;
}

export interface StartOptions {
  urlGuard?: SsrfGuard;
  keyCache?: ApiKeyCache;
  rateLimit?: RateLimitOptions;
}

/**
 * Name resolution without a network: every host name resolves to a fixed public address, so tests do not depend on
 * DNS and the SSRF check still sees a realistic answer.
 */
export const stubGuard = (allowInsecure = true): SsrfGuard =>
  createSsrfGuard({ allowInsecure }, async () => [{ address: '93.184.216.34', family: 4 }]);

/** The real API on a real Postgres pool, driven through fastify's inject (no network port). */
export async function startApi(options: StartOptions = {}): Promise<TestEnv> {
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 20 });
  const encryptionKey = Buffer.alloc(32, 7);
  const app = buildApp({
    logger: pino({ level: process.env.TEST_LOG_LEVEL ?? 'silent' }),
    checks: {
      postgres: async () => undefined,
      redis: async () => undefined,
      rabbitmq: async () => undefined,
    },
    healthTimeoutMs: 1000,
    ctx: {
      pool,
      // Low cost keeps the suite fast; the production hasher uses the library defaults.
      hasher: createPasswordHasher({ memoryCost: 1024, timeCost: 2, parallelism: 1 }),
      sessionTtlMs: 3_600_000,
      cookieSecure: false,
      encryptionKey,
      urlGuard: options.urlGuard ?? stubGuard(),
      keyCache: options.keyCache,
    },
    rateLimit: options.rateLimit,
  });
  await app.ready();
  return {
    app,
    pool,
    encryptionKey,
    async close() {
      await app.close();
      await pool.end();
    },
  };
}

export const uniqueEmail = (label = 'user'): string => `${label}-${randomUUID()}@example.com`;

export interface Call {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  url: string;
  cookie?: string;
  apiKey?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

export async function call(app: TestApp, c: Call) {
  const headers: Record<string, string> = { ...c.headers };
  if (c.cookie) headers.cookie = c.cookie;
  if (c.apiKey) headers.authorization = `Bearer ${c.apiKey}`;
  const res = await app.inject({
    method: c.method ?? 'GET',
    url: c.url,
    headers,
    payload: c.body === undefined ? undefined : (c.body as object),
  });
  return {
    status: res.statusCode,
    headers: res.headers,
    body: res.body
      ? res.headers['content-type']?.toString().includes('json')
        ? res.json()
        : res.body
      : undefined,
    raw: res,
  };
}

/** `hf_session=<token>` from a response's Set-Cookie, ready to send back as a Cookie header. */
export function sessionCookie(res: { raw: { headers: Record<string, unknown> } }): string {
  const setCookie = res.raw.headers['set-cookie'];
  const first = Array.isArray(setCookie) ? setCookie[0] : setCookie;
  const match = /hf_session=[^;]+/.exec(String(first));
  if (!match) throw new Error('no session cookie in response');
  return match[0];
}

export interface Account {
  email: string;
  cookie: string;
  userId: string;
  orgId: string;
}

export async function signup(
  app: TestApp,
  orgName = 'Acme',
  email = uniqueEmail(),
): Promise<Account> {
  const res = await call(app, {
    method: 'POST',
    url: '/v1/auth/signup',
    body: { email, password: PASSWORD, orgName },
  });
  if (res.status !== 201)
    throw new Error(`signup failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { email, cookie: sessionCookie(res), userId: res.body.user.id, orgId: res.body.org.id };
}

export async function login(app: TestApp, email: string, orgId?: string): Promise<string> {
  const res = await call(app, {
    method: 'POST',
    url: '/v1/auth/login',
    body: { email, password: PASSWORD, orgId },
  });
  if (res.status !== 200)
    throw new Error(`login failed: ${res.status} ${JSON.stringify(res.body)}`);
  return sessionCookie(res);
}

/** Creates a user in their own org, adds them to `owner`'s org with `role`, and signs them in to that org. */
export async function addMemberWithRole(
  app: TestApp,
  owner: Account,
  role: 'owner' | 'admin' | 'viewer',
): Promise<{ email: string; cookie: string; userId: string }> {
  const other = await signup(app, 'Own org of member');
  const add = await call(app, {
    method: 'POST',
    url: '/v1/members',
    cookie: owner.cookie,
    body: { email: other.email, role },
  });
  if (add.status !== 201)
    throw new Error(`add member failed: ${add.status} ${JSON.stringify(add.body)}`);
  return {
    email: other.email,
    userId: other.userId,
    cookie: await login(app, other.email, owner.orgId),
  };
}

export async function createApiKey(
  app: TestApp,
  cookie: string,
): Promise<{ id: string; key: string; prefix: string }> {
  const res = await call(app, { method: 'POST', url: '/v1/api-keys', cookie });
  if (res.status !== 201)
    throw new Error(`create key failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body;
}

export async function createApplication(
  app: TestApp,
  cookie: string,
  name = 'Acme Corp',
  uid?: string,
) {
  const res = await call(app, { method: 'POST', url: '/v1/apps', cookie, body: { name, uid } });
  if (res.status !== 201)
    throw new Error(`create app failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as { id: string; uid: string; name: string };
}

export async function createEndpointFor(
  app: TestApp,
  cookie: string,
  appRef: string,
  url = 'https://example.com/hook',
  eventFilter: string[] = [],
) {
  const res = await call(app, {
    method: 'POST',
    url: `/v1/apps/${appRef}/endpoints`,
    cookie,
    body: { url, event_filter: eventFilter },
  });
  if (res.status !== 201)
    throw new Error(`create endpoint failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as { id: string; secret: string; url: string };
}

export async function registerEventType(
  app: TestApp,
  cookie: string,
  name: string,
  schema: object = {},
) {
  const res = await call(app, {
    method: 'POST',
    url: '/v1/event-types',
    cookie,
    body: { name, schema },
  });
  if (res.status !== 201)
    throw new Error(`create event type failed: ${res.status} ${JSON.stringify(res.body)}`);
}

export async function sendMessage(
  app: TestApp,
  cookie: string,
  appRef: string,
  eventType: string,
  payload: object = { hello: 'world' },
  idempotencyKey?: string,
) {
  return call(app, {
    method: 'POST',
    url: `/v1/apps/${appRef}/messages`,
    cookie,
    body: { event_type: eventType, payload },
    headers: idempotencyKey ? { 'idempotency-key': idempotencyKey } : undefined,
  });
}
