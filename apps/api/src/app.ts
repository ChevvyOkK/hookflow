import Fastify from 'fastify';
import type { Logger } from 'pino';
import type { Checks } from './health.js';
import { runHealthChecks } from './health.js';

export interface AppOptions {
  logger: Logger;
  checks: Checks;
  healthTimeoutMs: number;
}

export function buildApp({ logger, checks, healthTimeoutMs }: AppOptions) {
  const app = Fastify({ loggerInstance: logger });

  app.get('/healthz', async (_req, reply) => {
    const report = await runHealthChecks(checks, healthTimeoutMs);
    return reply.code(report.status === 'ok' ? 200 : 503).send(report);
  });

  return app;
}
