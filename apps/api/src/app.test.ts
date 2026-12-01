import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import type { Ctx } from './auth.js';
import type { Checks } from './health.js';

const up = async (): Promise<void> => undefined;
const down = async (): Promise<void> => {
  throw new Error('connection refused');
};
const hang = (): Promise<void> => new Promise(() => undefined);

function app(checks: Checks) {
  // Routes that need the database are covered by the integration tests; /healthz and error shape need no pool.
  const ctx = {
    pool: undefined,
    hasher: undefined,
    sessionTtlMs: 1000,
    cookieSecure: false,
    encryptionKey: Buffer.alloc(32),
  } as unknown as Ctx;
  return buildApp({ logger: pino({ level: 'silent' }), checks, healthTimeoutMs: 100, ctx });
}

describe('GET /healthz', () => {
  it('returns 200 when every dependency is up', async () => {
    const res = await app({ postgres: up, redis: up, rabbitmq: up }).inject('/healthz');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      status: 'ok',
      checks: {
        postgres: { status: 'up' },
        redis: { status: 'up' },
        rabbitmq: { status: 'up' },
      },
    });
  });

  it('returns 503 and names the failing dependency', async () => {
    const res = await app({ postgres: up, redis: down, rabbitmq: up }).inject('/healthz');
    expect(res.statusCode).toBe(503);
    expect(res.json().checks.redis).toEqual({ status: 'down', error: 'connection refused' });
    expect(res.json().checks.postgres.status).toBe('up');
  });

  it('treats a hanging dependency as down after the timeout', async () => {
    const res = await app({ postgres: hang, redis: up, rabbitmq: up }).inject('/healthz');
    expect(res.statusCode).toBe(503);
    expect(res.json().checks.postgres.error).toMatch(/timed out/);
  });
});
