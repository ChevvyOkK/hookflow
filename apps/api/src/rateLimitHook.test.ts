import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import type { BucketLimit, Decision, RateLimiter } from './ratelimit.js';
import { registerRateLimits } from './rateLimitHook.js';

/** Exact token bucket with a manual clock, the same arithmetic as the Lua script. */
class FakeLimiter implements RateLimiter {
  now = 0;
  readonly seen: string[] = [];
  private readonly state = new Map<string, { tokens: number; ts: number }>();

  async consume(bucket: string, limit: BucketLimit): Promise<Decision> {
    this.seen.push(bucket);
    const s = this.state.get(bucket) ?? { tokens: limit.burst, ts: this.now };
    const tokens = Math.min(limit.burst, s.tokens + ((this.now - s.ts) * limit.perSecond) / 1000);
    const allowed = tokens >= 1;
    const left = allowed ? tokens - 1 : tokens;
    this.state.set(bucket, { tokens: left, ts: this.now });
    return {
      allowed,
      remaining: Math.floor(left),
      retryAfterMs: allowed ? 0 : Math.ceil(((1 - left) * 1000) / limit.perSecond),
    };
  }
}

const KEY = 'hfk_0123456789ab_' + 'A'.repeat(43);
const OTHER_KEY = 'hfk_ba9876543210_' + 'B'.repeat(43);

async function build(limiter: RateLimiter, over: { ip?: BucketLimit; key?: BucketLimit } = {}) {
  const app = Fastify();
  registerRateLimits(app, {
    limiter,
    ip: over.ip ?? { burst: 100, perSecond: 100 },
    key: over.key ?? { burst: 2, perSecond: 1 },
    auth: { burst: 2, perSecond: 0.5 },
  });
  app.get('/healthz', async () => ({ ok: true }));
  app.get('/v1/things', async () => ({ ok: true }));
  app.post('/v1/auth/login', async () => ({ ok: true }));
  await app.ready();
  return app;
}

const get = (app: Awaited<ReturnType<typeof build>>, url: string, key?: string) =>
  app.inject({
    method: 'GET',
    url,
    headers: key ? { authorization: `Bearer ${key}` } : undefined,
  });

describe('rate limit hook', () => {
  it('answers 429 problem+json with Retry-After once a key bucket is empty, and recovers with time', async () => {
    const limiter = new FakeLimiter();
    const app = await build(limiter);
    expect((await get(app, '/v1/things', KEY)).statusCode).toBe(200);
    expect((await get(app, '/v1/things', KEY)).statusCode).toBe(200);
    const refused = await get(app, '/v1/things', KEY);
    expect(refused.statusCode).toBe(429);
    expect(refused.headers['content-type']).toMatch(/problem\+json/);
    expect(refused.headers['retry-after']).toBe('1');
    expect(refused.json().type).toBe('urn:hookflow:problem:rate-limited');

    limiter.now += 1000; // one token refilled at 1 request per second
    expect((await get(app, '/v1/things', KEY)).statusCode).toBe(200);
    expect((await get(app, '/v1/things', KEY)).statusCode).toBe(429);
  });

  it('keeps keys independent of each other', async () => {
    const app = await build(new FakeLimiter());
    for (let i = 0; i < 2; i++) await get(app, '/v1/things', KEY);
    expect((await get(app, '/v1/things', KEY)).statusCode).toBe(429);
    expect((await get(app, '/v1/things', OTHER_KEY)).statusCode).toBe(200);
  });

  it('limits per client address regardless of credentials', async () => {
    const app = await build(new FakeLimiter(), { ip: { burst: 3, perSecond: 1 } });
    for (let i = 0; i < 3; i++) expect((await get(app, '/v1/things')).statusCode).toBe(200);
    expect((await get(app, '/v1/things')).statusCode).toBe(429);
  });

  it('never limits the health check', async () => {
    const limiter = new FakeLimiter();
    const app = await build(limiter, { ip: { burst: 1, perSecond: 1 } });
    for (let i = 0; i < 5; i++) expect((await get(app, '/healthz')).statusCode).toBe(200);
    expect(limiter.seen).toEqual([]);
  });

  it('does not create a key bucket for malformed keys (they only count against the address)', async () => {
    const limiter = new FakeLimiter();
    const app = await build(limiter);
    await get(app, '/v1/things', 'hfk_nope');
    expect(limiter.seen.every((b) => b.startsWith('ip:'))).toBe(true);
  });

  it('applies the stricter sign-in bucket only to sign-in', async () => {
    const app = await build(new FakeLimiter());
    const login = () => app.inject({ method: 'POST', url: '/v1/auth/login' });
    expect((await login()).statusCode).toBe(200);
    expect((await login()).statusCode).toBe(200);
    expect((await login()).statusCode).toBe(429);
    expect((await get(app, '/v1/things')).statusCode).toBe(200);
  });
});
