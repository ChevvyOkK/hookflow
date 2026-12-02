import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { SsrfError, encryptSecret, generateSigningSecret } from '@hookflow/core';
import { guard, principalOf, type Ctx } from '../auth.js';
import { withTx } from '../db.js';
import { notFound, unprocessable } from '../errors.js';
import { decodeCursor, encodeCursor, pageQuery, toPage } from '../pagination.js';
import { recordAudit } from '../repos/audit.js';
import {
  createEndpoint,
  deleteEndpoint,
  getEndpoint,
  listEndpoints,
  replaceEndpointSecret,
  updateEndpoint,
  type EndpointRow,
} from '../repos/endpoints.js';
import { appRef, requireApp } from './apps.js';

const security: Array<Record<string, string[]>> = [{ cookieAuth: [] }, { bearerAuth: [] }];

const endpointUrl = z
  .url({ protocol: /^https?$/ })
  .max(2048)
  .describe(
    'Where deliveries are POSTed. https only in production; private and metadata addresses are refused',
  );
const eventFilter = z
  .array(z.string().regex(/^[a-z0-9_.-]{1,128}$/))
  .max(100)
  .describe('Event types this endpoint receives; empty means all');
const rateLimit = z.number().int().min(1).max(10_000).nullable();

const endpointDto = z.object({
  id: z.string(),
  app_id: z.string(),
  url: z.string(),
  event_filter: z.array(z.string()),
  disabled_at: z.string().nullable(),
  rate_limit: z.number().nullable(),
  created_at: z.string(),
});
const endpointWithSecret = endpointDto.extend({
  secret: z.string().describe('Signing secret, shown only now. Format whsec_<base64>'),
});

const toDto = (e: EndpointRow): z.infer<typeof endpointDto> => ({
  id: e.id,
  app_id: e.app_id,
  url: e.url,
  event_filter: e.event_filter,
  disabled_at: e.disabled_at ? e.disabled_at.toISOString() : null,
  rate_limit: e.rate_limit,
  created_at: e.created_at.toISOString(),
});

export function endpointRoutes(app: FastifyInstance, ctx: Ctx): void {
  const r = app.withTypeProvider<ZodTypeProvider>();

  /** SSRF policy at write time; the worker checks again before every delivery. */
  async function assertSafeUrl(url: string): Promise<void> {
    try {
      await ctx.urlGuard.validateUrl(url);
    } catch (err) {
      if (err instanceof SsrfError) throw unprocessable('unsafe-endpoint-url', err.message);
      throw err;
    }
  }
  const params = z.object({ app: appRef, endpoint: z.uuid() });

  r.post(
    '/v1/apps/:app/endpoints',
    {
      preHandler: guard(ctx, 'write'),
      schema: {
        tags: ['endpoints'],
        security,
        params: z.object({ app: appRef }),
        body: z.object({
          url: endpointUrl,
          event_filter: eventFilter.default([]),
          rate_limit: rateLimit.default(null),
        }),
        response: { 201: endpointWithSecret },
      },
    },
    async (req, reply) => {
      const p = principalOf(req);
      const application = await requireApp(ctx, p.orgId, req.params.app);
      await assertSafeUrl(req.body.url);
      const secret = generateSigningSecret();
      const row = await withTx(ctx.pool, async (tx) => {
        const created = await createEndpoint(tx, p.orgId, application.id, {
          url: req.body.url,
          eventFilter: req.body.event_filter,
          rateLimit: req.body.rate_limit,
          secret: encryptSecret(ctx.encryptionKey, secret.raw),
        });
        if (!created) throw notFound('application');
        await recordAudit(tx, p.orgId, p.actorId, 'endpoint.created', `endpoint:${created.id}`);
        return created;
      });
      return reply.code(201).send({ ...toDto(row), secret: secret.display });
    },
  );

  r.get(
    '/v1/apps/:app/endpoints',
    {
      preHandler: guard(ctx, 'read'),
      schema: {
        tags: ['endpoints'],
        security,
        params: z.object({ app: appRef }),
        querystring: z.object(pageQuery),
        response: {
          200: z.object({ data: z.array(endpointDto), next_cursor: z.string().nullable() }),
        },
      },
    },
    async (req) => {
      const { orgId } = principalOf(req);
      const application = await requireApp(ctx, orgId, req.params.app);
      const c = decodeCursor(req.query.cursor, 2);
      const rows = await listEndpoints(
        ctx.pool,
        orgId,
        application.id,
        req.query.limit,
        c ? { ts: String(c[0]), id: String(c[1]) } : undefined,
      );
      return toPage(rows, req.query.limit, toDto, (e) => encodeCursor([e.cursor_ts, e.id]));
    },
  );

  r.get(
    '/v1/apps/:app/endpoints/:endpoint',
    {
      preHandler: guard(ctx, 'read'),
      schema: { tags: ['endpoints'], security, params, response: { 200: endpointDto } },
    },
    async (req) => {
      const { orgId } = principalOf(req);
      const application = await requireApp(ctx, orgId, req.params.app);
      const row = await getEndpoint(ctx.pool, orgId, application.id, req.params.endpoint);
      if (!row) throw notFound('endpoint');
      return toDto(row);
    },
  );

  r.patch(
    '/v1/apps/:app/endpoints/:endpoint',
    {
      preHandler: guard(ctx, 'write'),
      schema: {
        tags: ['endpoints'],
        security,
        params,
        body: z.object({
          url: endpointUrl.optional(),
          event_filter: eventFilter.optional(),
          rate_limit: rateLimit.optional(),
          disabled: z.boolean().optional().describe('true disables, false re-enables'),
        }),
        response: { 200: endpointDto },
      },
    },
    async (req) => {
      const p = principalOf(req);
      const application = await requireApp(ctx, p.orgId, req.params.app);
      if (req.body.url !== undefined) await assertSafeUrl(req.body.url);
      return withTx(ctx.pool, async (tx) => {
        const row = await updateEndpoint(tx, p.orgId, application.id, req.params.endpoint, {
          url: req.body.url,
          eventFilter: req.body.event_filter,
          rateLimit: req.body.rate_limit,
          disabled: req.body.disabled,
        });
        if (!row) throw notFound('endpoint');
        await recordAudit(tx, p.orgId, p.actorId, 'endpoint.updated', `endpoint:${row.id}`);
        return toDto(row);
      });
    },
  );

  r.delete(
    '/v1/apps/:app/endpoints/:endpoint',
    {
      preHandler: guard(ctx, 'write'),
      schema: { tags: ['endpoints'], security, params },
    },
    async (req, reply) => {
      const p = principalOf(req);
      const application = await requireApp(ctx, p.orgId, req.params.app);
      await withTx(ctx.pool, async (tx) => {
        if (!(await deleteEndpoint(tx, p.orgId, application.id, req.params.endpoint))) {
          throw notFound('endpoint');
        }
        await recordAudit(
          tx,
          p.orgId,
          p.actorId,
          'endpoint.deleted',
          `endpoint:${req.params.endpoint}`,
        );
      });
      return reply.code(204).send();
    },
  );

  r.post(
    '/v1/apps/:app/endpoints/:endpoint/rotate-secret',
    {
      preHandler: guard(ctx, 'write'),
      schema: {
        tags: ['endpoints'],
        security,
        summary: 'Replace the signing secret. The old secret stops working immediately',
        params,
        response: { 200: z.object({ secret: z.string() }) },
      },
    },
    async (req) => {
      const p = principalOf(req);
      const application = await requireApp(ctx, p.orgId, req.params.app);
      const secret = generateSigningSecret();
      await withTx(ctx.pool, async (tx) => {
        const ok = await replaceEndpointSecret(
          tx,
          p.orgId,
          application.id,
          req.params.endpoint,
          encryptSecret(ctx.encryptionKey, secret.raw),
        );
        if (!ok) throw notFound('endpoint');
        await recordAudit(
          tx,
          p.orgId,
          p.actorId,
          'endpoint.secret_rotated',
          `endpoint:${req.params.endpoint}`,
        );
      });
      return { secret: secret.display };
    },
  );
}
