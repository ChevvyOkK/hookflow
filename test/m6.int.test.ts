import { createSsrfGuard, type Publisher } from '@hookflow/core';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { processDelivery } from '../apps/worker/src/delivery.js';
import { ApiKeyCache } from '../apps/api/src/apiKeyCache.js';
import { RedisRateLimiter } from '../apps/api/src/ratelimit.js';
import {
  call,
  createApiKey,
  createApplication,
  createEndpointFor,
  redisUrl,
  registerEventType,
  sendMessage,
  signup,
  startApi,
  stubGuard,
  type TestEnv,
} from './helpers.js';
import { respond, startReceiver } from './receiver.js';

const redis = new Redis(redisUrl);
afterAll(async () => {
  redis.disconnect();
});

async function clearRedis(): Promise<void> {
  const keys = [...(await redis.keys('rl:*')), ...(await redis.keys('apikey*'))];
  if (keys.length > 0) await redis.del(...keys);
}
beforeEach(clearRedis);

describe('SSRF policy on endpoints (API)', () => {
  let prodEnv: TestEnv;
  let devEnv: TestEnv;
  beforeAll(async () => {
    // A guard with a stub resolver: "internal.test" resolves into the private range, everything else to a public IP.
    const resolver = async (host: string) => [
      host === 'internal.test'
        ? { address: '10.0.0.8', family: 4 }
        : { address: '93.184.216.34', family: 4 },
    ];
    prodEnv = await startApi({ urlGuard: createSsrfGuard({ allowInsecure: false }, resolver) });
    devEnv = await startApi({ urlGuard: createSsrfGuard({ allowInsecure: true }, resolver) });
  });
  afterAll(async () => {
    await prodEnv.close();
    await devEnv.close();
  });

  const create = async (env: TestEnv, url: string) => {
    const acct = await signup(env.app);
    const application = await createApplication(env.app, acct.cookie);
    return call(env.app, {
      method: 'POST',
      url: `/v1/apps/${application.id}/endpoints`,
      cookie: acct.cookie,
      body: { url },
    });
  };

  it.each([
    ['http://example.com/hook', 'https URLs'],
    ['https://127.0.0.1/hook', 'not allowed as a target'],
    ['https://[::1]/hook', 'not allowed as a target'],
    ['https://10.1.2.3/hook', 'not allowed as a target'],
    ['https://169.254.169.254/latest/meta-data/', 'not allowed as a target'],
    ['https://2130706433/hook', 'not allowed as a target'],
    ['https://internal.test/hook', 'resolves to 10.0.0.8'],
    ['https://user:pass@example.com/hook', 'credentials'],
  ])('production policy refuses %s', async (url, reason) => {
    const res = await create(prodEnv, url);
    expect(res.status).toBe(422);
    expect(res.body.type).toBe('urn:hookflow:problem:unsafe-endpoint-url');
    expect(res.body.detail).toContain(reason);
  });

  it('production policy accepts a public https URL', async () => {
    expect((await create(prodEnv, 'https://example.com/hook')).status).toBe(201);
  });

  it('development policy allows localhost receivers over http but never metadata addresses', async () => {
    expect((await create(devEnv, 'http://127.0.0.1:9000/hook')).status).toBe(201);
    expect((await create(devEnv, 'https://internal.test/hook')).status).toBe(201);
    expect((await create(devEnv, 'http://169.254.169.254/latest')).status).toBe(422);
  });

  it('is enforced on update too, so a safe endpoint cannot be repointed inside', async () => {
    const acct = await signup(prodEnv.app);
    const application = await createApplication(prodEnv.app, acct.cookie);
    const ep = await createEndpointFor(prodEnv.app, acct.cookie, application.id);
    const res = await call(prodEnv.app, {
      method: 'PATCH',
      url: `/v1/apps/${application.id}/endpoints/${ep.id}`,
      cookie: acct.cookie,
      body: { url: 'https://192.168.0.10/hook' },
    });
    expect(res.status).toBe(422);
  });
});

describe('SSRF policy in the worker', () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await startApi();
  });
  afterAll(() => env.close());

  const noPublisher: Publisher = { publish: async () => undefined, close: async () => undefined };

  it('records a blocked URL as a failed attempt and never sends the request', async () => {
    const receiver = await startReceiver(respond(200));
    try {
      const acct = await signup(env.app);
      const application = await createApplication(env.app, acct.cookie);
      await registerEventType(env.app, acct.cookie, 'a.b');
      // The API (development policy) accepted the loopback receiver; the worker below runs the production policy.
      await createEndpointFor(env.app, acct.cookie, application.id, receiver.url);
      const sent = await sendMessage(env.app, acct.cookie, application.id, 'a.b');
      const { rows } = await env.pool.query<{ id: string }>(
        'SELECT id FROM deliveries WHERE message_id = $1',
        [sent.body.id],
      );
      const deliveryId = rows[0]?.id as string;

      const result = await processDelivery(
        {
          pool: env.pool,
          publisher: noPublisher,
          encryptionKey: env.encryptionKey,
          timeoutMs: 3000,
          autoDisableThreshold: 5,
          guard: createSsrfGuard({ allowInsecure: false }),
        },
        deliveryId,
      );

      expect(result.kind).toBe('retry-scheduled');
      expect(receiver.hits).toHaveLength(0);
      const attempts = await env.pool.query(
        'SELECT response_status, error FROM attempts WHERE delivery_id = $1',
        [deliveryId],
      );
      expect(attempts.rows).toHaveLength(1);
      expect(attempts.rows[0].response_status).toBeNull();
      expect(attempts.rows[0].error).toContain('blocked by the SSRF policy');
    } finally {
      await receiver.close();
    }
  });
});

describe('Redis token bucket', () => {
  it('allows the burst, then refuses with a retry hint, then refills', async () => {
    const limiter = new RedisRateLimiter(redis);
    const limit = { burst: 3, perSecond: 2 };
    for (let i = 0; i < 3; i++) {
      expect((await limiter.consume('t:basic', limit)).allowed).toBe(true);
    }
    const refused = await limiter.consume('t:basic', limit);
    expect(refused.allowed).toBe(false);
    expect(refused.retryAfterMs).toBeGreaterThan(0);
    expect(refused.retryAfterMs).toBeLessThanOrEqual(500);

    await new Promise((resolve) => setTimeout(resolve, 600)); // 2 tokens per second: at least one is back
    expect((await limiter.consume('t:basic', limit)).allowed).toBe(true);
  });

  it('is atomic: 40 parallel requests against a burst of 10 let exactly 10 through', async () => {
    const limiter = new RedisRateLimiter(redis);
    const results = await Promise.all(
      Array.from({ length: 40 }, () =>
        limiter.consume('t:parallel', { burst: 10, perSecond: 0.001 }),
      ),
    );
    expect(results.filter((r) => r.allowed)).toHaveLength(10);
  });

  it('keeps buckets apart', async () => {
    const limiter = new RedisRateLimiter(redis);
    const limit = { burst: 1, perSecond: 0.001 };
    expect((await limiter.consume('t:a', limit)).allowed).toBe(true);
    expect((await limiter.consume('t:a', limit)).allowed).toBe(false);
    expect((await limiter.consume('t:b', limit)).allowed).toBe(true);
  });

  it('fails open, and reports the error, when Redis is unreachable', async () => {
    const dead = new Redis('redis://127.0.0.1:1', {
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
    });
    dead.on('error', () => undefined);
    const errors: unknown[] = [];
    const limiter = new RedisRateLimiter(dead, (e) => errors.push(e));
    const decision = await limiter.consume('t:dead', { burst: 1, perSecond: 1 });
    expect(decision.allowed).toBe(true);
    expect(errors).toHaveLength(1);
    dead.disconnect();
  });
});

describe('rate limits on the API', () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await startApi({
      rateLimit: {
        limiter: new RedisRateLimiter(redis),
        ip: { burst: 1000, perSecond: 1000 },
        key: { burst: 3, perSecond: 0.001 },
        auth: { burst: 2, perSecond: 0.001 },
      },
    });
  });
  afterAll(() => env.close());

  it('limits one API key without touching another', async () => {
    const acct = await signup(env.app);
    const a = await createApiKey(env.app, acct.cookie);
    const b = await createApiKey(env.app, acct.cookie);
    const hit = (apiKey: string) => call(env.app, { url: '/v1/apps', apiKey });
    for (let i = 0; i < 3; i++) expect((await hit(a.key)).status).toBe(200);
    const refused = await hit(a.key);
    expect(refused.status).toBe(429);
    expect(refused.headers['retry-after']).toBeDefined();
    expect(refused.headers['content-type']).toMatch(/problem\+json/);
    expect((await hit(b.key)).status).toBe(200);
  });

  it('limits sign-in attempts per address', async () => {
    await clearRedis();
    const attempt = () =>
      call(env.app, {
        method: 'POST',
        url: '/v1/auth/login',
        body: { email: 'nobody@example.com', password: 'wrong-password' },
      });
    expect((await attempt()).status).toBe(401);
    expect((await attempt()).status).toBe(401);
    expect((await attempt()).status).toBe(429);
  });

  it('limits per client address', async () => {
    await clearRedis();
    const limited = await startApi({
      rateLimit: {
        limiter: new RedisRateLimiter(redis),
        ip: { burst: 2, perSecond: 0.001 },
        key: { burst: 100, perSecond: 100 },
        auth: { burst: 100, perSecond: 100 },
      },
    });
    try {
      expect((await call(limited.app, { url: '/v1/auth/me' })).status).toBe(401);
      expect((await call(limited.app, { url: '/v1/auth/me' })).status).toBe(401);
      expect((await call(limited.app, { url: '/v1/auth/me' })).status).toBe(429);
      expect((await call(limited.app, { url: '/healthz' })).status).toBe(200); // exempt
    } finally {
      await limited.close();
    }
  });
});

describe('API key cache', () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await startApi({ keyCache: new ApiKeyCache(redis, 60) });
  });
  afterAll(() => env.close());

  it('serves repeated requests from Redis, stores no secret, and revocation takes effect at once', async () => {
    const acct = await signup(env.app);
    const key = await createApiKey(env.app, acct.cookie);
    const hit = () => call(env.app, { url: '/v1/apps', apiKey: key.key });

    expect(await redis.get(`apikey:${key.prefix}`)).toBeNull();
    expect((await hit()).status).toBe(200);
    const cached = await redis.get(`apikey:${key.prefix}`);
    expect(cached).not.toBeNull();
    // The secret part follows the prefix; it may itself contain '_', so do not split on it.
    expect(cached).not.toContain(key.key.slice(key.prefix.length + 1));
    expect(await redis.ttl(`apikey:${key.prefix}`)).toBeGreaterThan(0);

    // Proof that Postgres is not consulted: revoking behind the cache's back is not noticed until the TTL ends.
    await env.pool.query('UPDATE api_keys SET revoked_at = now() WHERE id = $1', [key.id]);
    expect((await hit()).status).toBe(200);
    await env.pool.query('UPDATE api_keys SET revoked_at = NULL WHERE id = $1', [key.id]);

    // Revoking through the API invalidates the cache immediately.
    const del = await call(env.app, {
      method: 'DELETE',
      url: `/v1/api-keys/${key.id}`,
      cookie: acct.cookie,
    });
    expect(del.status).toBe(204);
    expect((await hit()).status).toBe(401);
    expect(await redis.get(`apikey:${key.prefix}`)).toBe('revoked');
  });

  it('does not cache a key that is revoked in Postgres, and rejects wrong secrets from the cache', async () => {
    const acct = await signup(env.app);
    const key = await createApiKey(env.app, acct.cookie);
    await env.pool.query('UPDATE api_keys SET revoked_at = now() WHERE id = $1', [key.id]);
    expect((await call(env.app, { url: '/v1/apps', apiKey: key.key })).status).toBe(401);
    expect(await redis.get(`apikey:${key.prefix}`)).toBeNull();

    const other = await createApiKey(env.app, acct.cookie);
    expect((await call(env.app, { url: '/v1/apps', apiKey: other.key })).status).toBe(200);
    const forged = `${other.prefix}_${'A'.repeat(43)}`;
    expect((await call(env.app, { url: '/v1/apps', apiKey: forged })).status).toBe(401);
  });

  it('stub guard is a development guard (sanity check of the test setup)', () => {
    expect(stubGuard().policy.allowInsecure).toBe(true);
  });
});
