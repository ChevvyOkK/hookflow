import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { buildApp } from './app.js';
import type { Ctx } from './auth.js';
import { decodeCursor, encodeCursor, toPage } from './pagination.js';

const up = async (): Promise<void> => undefined;
const ctx = {
  pool: undefined,
  hasher: undefined,
  sessionTtlMs: 1000,
  cookieSecure: false,
  encryptionKey: Buffer.alloc(32),
} as unknown as Ctx;
const app = buildApp({
  logger: pino({ level: 'silent' }),
  checks: { postgres: up, redis: up, rabbitmq: up },
  healthTimeoutMs: 100,
  ctx,
});

describe('problem+json errors (RFC 9457)', () => {
  it('answers an unknown route with a 404 problem', async () => {
    const res = await app.inject('/v1/nope');
    expect(res.statusCode).toBe(404);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(res.json()).toMatchObject({
      type: 'urn:hookflow:problem:not-found',
      title: 'Not found',
      status: 404,
      instance: '/v1/nope',
    });
  });

  it('answers a schema violation with a 400 problem listing the errors', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/auth/signup',
      payload: { email: 'not-an-email', password: 'short', orgName: '' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.headers['content-type']).toMatch(/^application\/problem\+json/);
    const body = res.json();
    expect(body).toMatchObject({ type: 'urn:hookflow:problem:validation', status: 400 });
    expect(body.errors.length).toBeGreaterThanOrEqual(3);
  });

  it('answers an unauthenticated request to a protected route with a 401 problem', async () => {
    const res = await app.inject('/v1/members');
    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({ type: 'urn:hookflow:problem:unauthorized', status: 401 });
  });

  it('rejects a malformed API key before touching the database', async () => {
    const res = await app.inject({
      url: '/v1/members',
      headers: { authorization: 'Bearer nonsense' },
    });
    expect(res.statusCode).toBe(401);
  });
});

describe('openapi', () => {
  it('is generated from the route schemas', async () => {
    const res = await app.inject('/openapi.json');
    expect(res.statusCode).toBe(200);
    const spec = res.json();
    expect(spec.openapi).toBe('3.1.0');
    expect(Object.keys(spec.paths)).toEqual(
      expect.arrayContaining(['/v1/auth/signup', '/v1/members', '/v1/api-keys', '/v1/audit-log']),
    );
    expect(
      spec.paths['/v1/auth/signup'].post.requestBody.content['application/json'].schema.required,
    ).toEqual(expect.arrayContaining(['email', 'password', 'orgName']));
  });
});

describe('cursor pagination helpers', () => {
  it('round-trips and rejects garbage with a 400 problem', () => {
    expect(decodeCursor(encodeCursor(['a', 5]), 2)).toEqual(['a', 5]);
    expect(decodeCursor(undefined, 2)).toBeUndefined();
    expect(() => decodeCursor('%%%', 1)).toThrow(/Invalid cursor/);
    expect(() => decodeCursor(encodeCursor(['a']), 2)).toThrow(/Invalid cursor/);
  });

  it('uses the extra row only to signal another page', () => {
    const rows = [1, 2, 3];
    expect(
      toPage(
        rows,
        2,
        (n) => n,
        (n) => `c${n}`,
      ),
    ).toEqual({ data: [1, 2], next_cursor: 'c2' });
    expect(
      toPage(
        [1, 2],
        2,
        (n) => n,
        (n) => `c${n}`,
      ),
    ).toEqual({ data: [1, 2], next_cursor: null });
    expect(
      toPage(
        [],
        2,
        (n) => n,
        (n) => `c${n}`,
      ),
    ).toEqual({ data: [], next_cursor: null });
  });
});
