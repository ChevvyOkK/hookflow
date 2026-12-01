import { parseEncryptionKey } from '@hookflow/core';
import { pino } from 'pino';
import { buildApp } from './app.js';
import { createDependencies } from './checks.js';
import { loadConfig } from './config.js';
import { createPasswordHasher } from './security/passwords.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = pino({
    level: config.LOG_LEVEL,
    base: { service: 'api' },
    redact: ['req.headers.authorization', 'req.headers.cookie'],
  });
  const deps = createDependencies(config);
  const app = buildApp({
    logger,
    checks: deps.checks,
    healthTimeoutMs: config.HEALTH_TIMEOUT_MS,
    ctx: {
      pool: deps.pool,
      hasher: createPasswordHasher(),
      sessionTtlMs: config.SESSION_TTL_HOURS * 3_600_000,
      cookieSecure: config.COOKIE_SECURE,
      encryptionKey: parseEncryptionKey(config.ENCRYPTION_KEY),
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
