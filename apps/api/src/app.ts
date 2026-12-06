import { randomUUID } from 'node:crypto';
import cookie from '@fastify/cookie';
import swagger from '@fastify/swagger';
import Fastify, { type FastifyBaseLogger } from 'fastify';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod';
import type { Logger } from 'pino';
import type { Ctx } from './auth.js';
import { registerProblemHandlers } from './errors.js';
import type { Checks } from './health.js';
import { runHealthChecks } from './health.js';
import { registerRateLimits, type RateLimitOptions } from './rateLimitHook.js';
import { apiKeyRoutes } from './routes/apiKeys.js';
import { authRoutes } from './routes/auth.js';
import { appRoutes } from './routes/apps.js';
import { deliveryRoutes } from './routes/deliveries.js';
import { endpointRoutes } from './routes/endpoints.js';
import { eventTypeRoutes } from './routes/eventTypes.js';
import { statsRoutes } from './routes/stats.js';
import { memberRoutes } from './routes/members.js';
import { messageRoutes } from './routes/messages.js';

export interface AppOptions {
  logger: Logger;
  checks: Checks;
  healthTimeoutMs: number;
  ctx: Ctx;
  /** Per-IP, per-API-key and login rate limits; omitted means unlimited (tests, local use without Redis). */
  rateLimit?: RateLimitOptions;
  /** Take the client address from X-Forwarded-For. Only behind a proxy that sets it (see docs/security.md). */
  trustProxy?: boolean;
}

export function buildApp({
  logger,
  checks,
  healthTimeoutMs,
  ctx,
  rateLimit,
  trustProxy = false,
}: AppOptions) {
  const app = Fastify({
    loggerInstance: logger as FastifyBaseLogger,
    requestIdHeader: false,
    genReqId: () => randomUUID(),
    bodyLimit: 512 * 1024,
    trustProxy,
  });
  app.addHook('onRequest', (request, reply, done) => {
    reply.header('x-request-id', request.id);
    done();
  });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerProblemHandlers(app);
  if (rateLimit) registerRateLimits(app, rateLimit);

  void app.register(cookie);
  void app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'HookFlow API',
        version: '0.1.0',
        description:
          'Reliable webhook delivery. Errors use RFC 9457 problem details (application/problem+json).',
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            description: 'API key: hfk_<prefix>_<secret>',
          },
          cookieAuth: { type: 'apiKey', in: 'cookie', name: 'hf_session' },
        },
      },
    },
    transform: jsonSchemaTransform,
  });

  app.get('/healthz', { schema: { hide: true } }, async (_req, reply) => {
    const report = await runHealthChecks(checks, healthTimeoutMs);
    return reply.code(report.status === 'ok' ? 200 : 503).send(report);
  });
  app.get('/openapi.json', { schema: { hide: true } }, async () => app.swagger());

  // Routes live in their own plugin scope so they load after swagger and are visible to its onRoute hook.
  void app.register(async (scope) => {
    authRoutes(scope, ctx);
    memberRoutes(scope, ctx);
    apiKeyRoutes(scope, ctx);
    appRoutes(scope, ctx);
    endpointRoutes(scope, ctx);
    eventTypeRoutes(scope, ctx);
    messageRoutes(scope, ctx);
    deliveryRoutes(scope, ctx);
    statsRoutes(scope, ctx);
  });

  return app;
}
