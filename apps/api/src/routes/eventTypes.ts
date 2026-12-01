import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { guard, principalOf, type Ctx } from '../auth.js';
import { withTx } from '../db.js';
import { conflict, unprocessable } from '../errors.js';
import { decodeCursor, encodeCursor, pageQuery, toPage } from '../pagination.js';
import { recordAudit } from '../repos/audit.js';
import { createEventType, listEventTypes } from '../repos/eventTypes.js';
import { compileSchema } from '../schemas.js';

const security: Array<Record<string, string[]>> = [{ cookieAuth: [] }, { bearerAuth: [] }];
const eventTypeDto = z.object({
  name: z.string(),
  schema: z.record(z.string(), z.unknown()),
});

export function eventTypeRoutes(app: FastifyInstance, ctx: Ctx): void {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.post(
    '/v1/event-types',
    {
      preHandler: guard(ctx, 'write'),
      schema: {
        tags: ['event-types'],
        security,
        summary: 'Register an event type with a JSON Schema (2020-12) for its payload',
        body: z.object({
          name: z
            .string()
            .regex(/^[a-z0-9_.-]{1,128}$/)
            .describe('e.g. invoice.paid'),
          schema: z.record(z.string(), z.unknown()).default({}),
        }),
        response: { 201: eventTypeDto },
      },
    },
    async (req, reply) => {
      const p = principalOf(req);
      if (JSON.stringify(req.body.schema).length > 64 * 1024) {
        throw unprocessable('invalid-schema', 'The schema is larger than 64 KiB');
      }
      try {
        compileSchema(req.body.schema);
      } catch (err) {
        throw unprocessable('invalid-schema', `Not a valid JSON Schema: ${(err as Error).message}`);
      }
      const created = await withTx(ctx.pool, async (tx) => {
        const row = await createEventType(tx, p.orgId, req.body.name, req.body.schema);
        if (!row) throw conflict(`Event type "${req.body.name}" already exists`);
        await recordAudit(tx, p.orgId, p.actorId, 'event_type.created', `event_type:${row.name}`);
        return row;
      });
      return reply
        .code(201)
        .send({ name: created.name, schema: created.schema as Record<string, unknown> });
    },
  );

  r.get(
    '/v1/event-types',
    {
      preHandler: guard(ctx, 'read'),
      schema: {
        tags: ['event-types'],
        security,
        querystring: z.object(pageQuery),
        response: {
          200: z.object({ data: z.array(eventTypeDto), next_cursor: z.string().nullable() }),
        },
      },
    },
    async (req) => {
      const { orgId } = principalOf(req);
      const after = decodeCursor(req.query.cursor, 1)?.[0] as string | undefined;
      const rows = await listEventTypes(ctx.pool, orgId, req.query.limit, after);
      return toPage(
        rows,
        req.query.limit,
        (e) => ({ name: e.name, schema: e.schema as Record<string, unknown> }),
        (e) => encodeCursor([e.name]),
      );
    },
  );
}
