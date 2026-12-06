import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { guard, principalOf, type Ctx } from '../auth.js';
import { withTx } from '../db.js';
import { ProblemError, notFound, unprocessable } from '../errors.js';
import { decodeCursor, encodeCursor, pageQuery, toPage } from '../pagination.js';
import { getEventType } from '../repos/eventTypes.js';
import {
  getMessage,
  insertMessage,
  listDeliveriesOfMessage,
  listMessages,
  type MessageRow,
} from '../repos/messages.js';
import { validatorFor } from '../schemas.js';
import { appRef, requireApp } from './apps.js';

const security: Array<Record<string, string[]>> = [{ cookieAuth: [] }, { bearerAuth: [] }];
export const MAX_PAYLOAD_BYTES = 256 * 1024;

const messageDto = z.object({
  id: z.string(),
  app_id: z.string(),
  event_type: z.string(),
  payload: z.unknown(),
  idempotency_key: z.string().nullable(),
  created_at: z.string(),
});
const acceptedDto = messageDto.extend({
  deliveries: z.number().describe('Number of endpoints this message will be delivered to'),
});
const deliveryDto = z.object({
  id: z.string(),
  endpoint_id: z.string(),
  status: z.enum(['pending', 'succeeded', 'failed']),
  attempt_count: z.number(),
  next_attempt_at: z.string().nullable(),
});

const listItemDto = messageDto.extend({
  delivery_status: z
    .enum(['none', 'pending', 'succeeded', 'failed'])
    .describe('Worst delivery status: failed > pending > succeeded; none without deliveries'),
});

const toDto = (m: MessageRow): z.infer<typeof messageDto> => ({
  id: m.id,
  app_id: m.app_id,
  event_type: m.event_type,
  payload: m.payload,
  idempotency_key: m.idempotency_key,
  created_at: m.created_at.toISOString(),
});

export function messageRoutes(app: FastifyInstance, ctx: Ctx): void {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.post(
    '/v1/apps/:app/messages',
    {
      preHandler: guard(ctx, 'write'),
      // The payload limit is 256 KiB; the body is the payload plus a small envelope. Refused before it is parsed.
      bodyLimit: MAX_PAYLOAD_BYTES + 8 * 1024,
      schema: {
        tags: ['messages'],
        security,
        summary: 'Send an event to every subscribed endpoint of the application',
        description:
          'Returns 201 once the message and its deliveries are committed together with their outbox rows; ' +
          'delivery itself is asynchronous. Repeating a request with the same Idempotency-Key returns the ' +
          'original message with 200 and creates nothing.',
        params: z.object({ app: appRef }),
        headers: z.object({
          'idempotency-key': z.string().min(1).max(256).optional(),
        }),
        body: z.object({
          event_type: z.string().regex(/^[a-z0-9_.-]{1,128}$/),
          payload: z.record(z.string(), z.unknown()),
        }),
        response: { 200: acceptedDto, 201: acceptedDto },
      },
    },
    async (req, reply) => {
      const p = principalOf(req);
      const application = await requireApp(ctx, p.orgId, req.params.app);

      if (Buffer.byteLength(JSON.stringify(req.body.payload)) > MAX_PAYLOAD_BYTES) {
        throw new ProblemError(
          413,
          'payload-too-large',
          'Payload too large',
          `The payload is larger than ${MAX_PAYLOAD_BYTES / 1024} KiB`,
        );
      }
      const eventType = await getEventType(ctx.pool, p.orgId, req.body.event_type);
      if (!eventType) {
        throw unprocessable(
          'unknown-event-type',
          `Event type "${req.body.event_type}" is not registered`,
        );
      }
      const validate = validatorFor(eventType.schema);
      if (!validate(req.body.payload)) {
        throw unprocessable(
          'payload-schema-mismatch',
          'The payload does not match the event type schema',
          {
            errors: (validate.errors ?? []).map((e) => ({
              path: e.instancePath || '/',
              message: e.message,
            })),
          },
        );
      }

      const idempotencyKey = req.headers['idempotency-key'] ?? null;
      const outcome = await withTx(ctx.pool, (tx) =>
        insertMessage(tx, p.orgId, application.id, {
          eventType: req.body.event_type,
          payload: req.body.payload,
          idempotencyKey,
        }),
      );
      if (!outcome) throw notFound('application');
      if (!outcome.created && !outcome.sameContent) {
        throw unprocessable(
          'idempotency-key-reuse',
          'This Idempotency-Key was already used with a different event type or payload',
        );
      }
      if (!outcome.created) reply.header('idempotent-replayed', 'true');
      req.log.info(
        {
          messageId: outcome.message.id,
          deliveries: outcome.deliveries,
          replayed: !outcome.created,
        },
        'event accepted',
      );
      return reply
        .code(outcome.created ? 201 : 200)
        .send({ ...toDto(outcome.message), deliveries: outcome.deliveries });
    },
  );

  r.get(
    '/v1/apps/:app/messages',
    {
      preHandler: guard(ctx, 'read'),
      schema: {
        tags: ['messages'],
        security,
        params: z.object({ app: appRef }),
        querystring: z.object({
          ...pageQuery,
          status: z
            .enum(['pending', 'succeeded', 'failed'])
            .optional()
            .describe('Has a delivery in this status'),
          event_type: z.string().max(128).optional(),
        }),
        response: {
          200: z.object({ data: z.array(listItemDto), next_cursor: z.string().nullable() }),
        },
      },
    },
    async (req) => {
      const { orgId } = principalOf(req);
      const application = await requireApp(ctx, orgId, req.params.app);
      const c = decodeCursor(req.query.cursor, 2);
      const rows = await listMessages(
        ctx.pool,
        orgId,
        application.id,
        { status: req.query.status, eventType: req.query.event_type },
        req.query.limit,
        c ? { ts: String(c[0]), id: String(c[1]) } : undefined,
      );
      return toPage(
        rows,
        req.query.limit,
        (m) => ({ ...toDto(m), delivery_status: m.delivery_status ?? 'none' }),
        (m) => encodeCursor([m.cursor_ts, m.id]),
      );
    },
  );

  r.get(
    '/v1/messages/:msg',
    {
      preHandler: guard(ctx, 'read'),
      schema: {
        tags: ['messages'],
        security,
        params: z.object({ msg: z.uuid() }),
        response: { 200: messageDto.extend({ deliveries: z.array(deliveryDto) }) },
      },
    },
    async (req) => {
      const { orgId } = principalOf(req);
      const message = await getMessage(ctx.pool, orgId, req.params.msg);
      if (!message) throw notFound('message');
      const deliveries = await listDeliveriesOfMessage(ctx.pool, orgId, message.id);
      return {
        ...toDto(message),
        deliveries: deliveries.map((d) => ({
          ...d,
          next_attempt_at: d.next_attempt_at ? d.next_attempt_at.toISOString() : null,
        })),
      };
    },
  );
}
