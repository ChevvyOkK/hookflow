import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { guard, principalOf, type Ctx } from '../auth.js';
import { attemptStats } from '../repos/stats.js';
import { appRef, requireApp } from './apps.js';

const security: Array<Record<string, string[]>> = [{ cookieAuth: [] }, { bearerAuth: [] }];
const HOUR_MS = 3_600_000;

export function statsRoutes(app: FastifyInstance, ctx: Ctx): void {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.get(
    '/v1/apps/:app/stats',
    {
      preHandler: guard(ctx, 'read'),
      schema: {
        tags: ['apps'],
        security,
        summary: 'Hourly delivery attempts, success counts and latency percentiles',
        params: z.object({ app: appRef }),
        querystring: z.object({ hours: z.coerce.number().int().min(1).max(168).default(24) }),
        response: {
          200: z.object({
            hours: z.number(),
            buckets: z.array(
              z.object({
                hour: z.string(),
                ok: z.number(),
                failed: z.number(),
                p50_ms: z.number().nullable(),
                p95_ms: z.number().nullable(),
              }),
            ),
          }),
        },
      },
    },
    async (req) => {
      const { orgId } = principalOf(req);
      const application = await requireApp(ctx, orgId, req.params.app);
      const rows = await attemptStats(ctx.pool, orgId, application.id, req.query.hours);
      const byHour = new Map(rows.map((b) => [b.bucket.getTime(), b]));
      const currentHour = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
      const buckets = [];
      for (let i = req.query.hours - 1; i >= 0; i--) {
        const t = currentHour - i * HOUR_MS;
        const b = byHour.get(t);
        buckets.push({
          hour: new Date(t).toISOString(),
          ok: b?.ok ?? 0,
          failed: b?.failed ?? 0,
          p50_ms: b?.p50_ms == null ? null : Math.round(Number(b.p50_ms)),
          p95_ms: b?.p95_ms == null ? null : Math.round(Number(b.p95_ms)),
        });
      }
      return { hours: req.query.hours, buckets };
    },
  );
}
