import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { guard, principalOf, type Ctx } from '../auth.js';
import { withTx } from '../db.js';
import { conflict, notFound } from '../errors.js';
import { decodeCursor, encodeCursor, pageQuery, toPage } from '../pagination.js';
import { recordAudit } from '../repos/audit.js';
import { listAttempts, requestRetry } from '../repos/deliveries.js';
import { getMessage } from '../repos/messages.js';

const security: Array<Record<string, string[]>> = [{ cookieAuth: [] }, { bearerAuth: [] }];

const attemptDto = z.object({
  id: z.string(),
  delivery_id: z.string(),
  endpoint_id: z.string(),
  started_at: z.string(),
  duration_ms: z.number().nullable(),
  response_status: z.number().nullable(),
  response_body: z.string().nullable().describe('First 4 KB of the receiver response'),
  error: z
    .string()
    .nullable()
    .describe('Network error or timeout; null when the receiver answered'),
});

export function deliveryRoutes(app: FastifyInstance, ctx: Ctx): void {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.get(
    '/v1/messages/:msg/attempts',
    {
      preHandler: guard(ctx, 'read'),
      schema: {
        tags: ['messages'],
        security,
        summary: 'Delivery attempts of a message, oldest first',
        params: z.object({ msg: z.uuid() }),
        querystring: z.object(pageQuery),
        response: {
          200: z.object({ data: z.array(attemptDto), next_cursor: z.string().nullable() }),
        },
      },
    },
    async (req) => {
      const { orgId } = principalOf(req);
      const message = await getMessage(ctx.pool, orgId, req.params.msg);
      if (!message) throw notFound('message');
      const after = decodeCursor(req.query.cursor, 1)?.[0] as string | undefined;
      const rows = await listAttempts(ctx.pool, orgId, message.id, req.query.limit, after);
      return toPage(
        rows,
        req.query.limit,
        (a) => ({ ...a, started_at: a.started_at.toISOString() }),
        (a) => encodeCursor([a.id]),
      );
    },
  );

  r.post(
    '/v1/deliveries/:id/retry',
    {
      preHandler: guard(ctx, 'write'),
      schema: {
        tags: ['deliveries'],
        security,
        summary: 'Retry a failed delivery with a fresh attempt budget',
        description:
          'Only deliveries in status failed can be retried (409 otherwise), and only while their endpoint is enabled. ' +
          'The delivery goes back to pending and is queued through the outbox; the response is 202.',
        params: z.object({ id: z.uuid() }),
        response: {
          202: z.object({
            id: z.string(),
            endpoint_id: z.string(),
            status: z.enum(['pending', 'succeeded', 'failed']),
            attempt_count: z.number(),
          }),
        },
      },
    },
    async (req, reply) => {
      const p = principalOf(req);
      const outcome = await withTx(ctx.pool, async (tx) => {
        const result = await requestRetry(tx, p.orgId, req.params.id);
        if (result.kind === 'queued') {
          await recordAudit(
            tx,
            p.orgId,
            p.actorId,
            'delivery.retried',
            `delivery:${req.params.id}`,
          );
        }
        return result;
      });
      switch (outcome.kind) {
        case 'not-found':
          throw notFound('delivery');
        case 'not-failed':
          throw conflict(`Only failed deliveries can be retried; this one is ${outcome.status}`);
        case 'endpoint-disabled':
          throw conflict('The endpoint is disabled; re-enable it before retrying');
        case 'queued':
          return reply.code(202).send({
            id: outcome.delivery.id,
            endpoint_id: outcome.delivery.endpoint_id,
            status: outcome.delivery.status,
            attempt_count: outcome.delivery.attempt_count,
          });
      }
    },
  );
}
