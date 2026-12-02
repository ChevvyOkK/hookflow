import { createSsrfGuard, parseEncryptionKey } from '@hookflow/core';
import { pino } from 'pino';
import { ApiKeyCache } from './apiKeyCache.js';
import { buildApp } from './app.js';
import { createDependencies } from './checks.js';
import { loadConfig } from './config.js';
import { RedisRateLimiter } from './ratelimit.js';
import { createPasswordHasher } from './security/passwords.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = pino({
    level: config.LOG_LEVEL,
    base: { service: 'api' },
    redact: ['req.headers.authorization', 'req.headers.cookie'],
  });
  const deps = createDependencies(config);
  // Redis trouble is logged (rate-limited to one line per 10 s) and never fails a request.
  let lastRedisLog = 0;
  const onRedisError = (err: unknown): void => {
    if (Date.now() - lastRedisLog < 10_000) return;
    lastRedisLog = Date.now();
    logger.warn({ err }, 'redis unavailable: rate limits and API key cache are bypassed');
  };
  // The client is lazy; connect now (ioredis keeps reconnecting by itself if Redis is down at startup).
  await deps.redis.connect().catch(onRedisError);
  const app = buildApp({
    logger,
    trustProxy: config.TRUST_PROXY,
    rateLimit: {
      limiter: new RedisRateLimiter(deps.redis, onRedisError),
      ip: { burst: config.RATE_LIMIT_IP_BURST, perSecond: config.RATE_LIMIT_IP_RPS },
      key: { burst: config.RATE_LIMIT_KEY_BURST, perSecond: config.RATE_LIMIT_KEY_RPS },
      auth: { burst: config.RATE_LIMIT_AUTH_BURST, perSecond: config.RATE_LIMIT_AUTH_RPS },
    },
    checks: deps.checks,
    healthTimeoutMs: config.HEALTH_TIMEOUT_MS,
    ctx: {
      pool: deps.pool,
      hasher: createPasswordHasher(),
      sessionTtlMs: config.SESSION_TTL_HOURS * 3_600_000,
      cookieSecure: config.COOKIE_SECURE,
      encryptionKey: parseEncryptionKey(config.ENCRYPTION_KEY),
      // Outside production http:// and loopback/private targets are allowed so receivers on localhost work.
      urlGuard: createSsrfGuard({ allowInsecure: config.NODE_ENV !== 'production' }),
      keyCache: new ApiKeyCache(deps.redis, config.API_KEY_CACHE_TTL_SECONDS, onRedisError),
    },
  });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info({ signal }, 'shutting down');
    await app.close();
    await deps.close();
    process.exit(0);
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));

  await app.listen({ host: config.HOST, port: config.PORT });
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
