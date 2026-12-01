import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { guard, principalOf, type Ctx } from '../auth.js';
import { withTx } from '../db.js';
import { conflict, notFound } from '../errors.js';
import { decodeCursor, encodeCursor, pageQuery, toPage } from '../pagination.js';
import { createApp, deleteApp, getApp, listApps, renameApp, type AppRow } from '../repos/apps.js';
import { recordAudit } from '../repos/audit.js';

const security: Array<Record<string, string[]>> = [{ cookieAuth: [] }, { bearerAuth: [] }];

const appDto = z.object({
  id: z.string(),
  name: z.string(),
  uid: z.string(),
  created_at: z.string(),
});
export const appRef = z.string().min(1).max(128).describe('Application id (uuid) or its uid');

const toDto = (a: AppRow): z.infer<typeof appDto> => ({
  id: a.id,
  name: a.name,
  uid: a.uid,
  created_at: a.created_at.toISOString(),
});

/** Resolves `:app` inside the caller's organization; anything else, including another org's app, is a 404. */
export async function requireApp(ctx: Ctx, orgId: string, ref: string): Promise<AppRow> {
  const app = await getApp(ctx.pool, orgId, ref);
  if (!app) throw notFound('application');
  return app;
}

export function appRoutes(app: FastifyInstance, ctx: Ctx): void {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.post(
    '/v1/apps',
    {
      preHandler: guard(ctx, 'write'),
      schema: {
        tags: ['apps'],
        security,
        summary: 'Create an application (a customer of yours that receives webhooks)',
        body: z.object({
          name: z.string().trim().min(1).max(200),
          uid: z
            .string()
            .regex(/^[A-Za-z0-9_.-]{1,128}$/)
            .optional()
            .describe('Your own stable identifier; generated when omitted'),
        }),
        response: { 201: appDto },
      },
    },
    async (req, reply) => {
      const p = principalOf(req);
      const uid = req.body.uid ?? `app_${randomBytes(9).toString('base64url')}`;
      const created = await withTx(ctx.pool, async (tx) => {
        const row = await createApp(tx, p.orgId, req.body.name, uid);
        if (!row) throw conflict(`An application with uid "${uid}" already exists`);
        await recordAudit(tx, p.orgId, p.actorId, 'app.created', `app:${row.id}`);
        return row;
      });
      return reply.code(201).send(toDto(created));
    },
  );

  r.get(
    '/v1/apps',
    {
      preHandler: guard(ctx, 'read'),
      schema: {
        tags: ['apps'],
        security,
        querystring: z.object(pageQuery),
        response: { 200: z.object({ data: z.array(appDto), next_cursor: z.string().nullable() }) },
      },
    },
    async (req) => {
      const { orgId } = principalOf(req);
      const c = decodeCursor(req.query.cursor, 2);
      const rows = await listApps(
        ctx.pool,
        orgId,
        req.query.limit,
        c ? { ts: String(c[0]), id: String(c[1]) } : undefined,
      );
      return toPage(rows, req.query.limit, toDto, (a) => encodeCursor([a.cursor_ts, a.id]));
    },
  );

  r.get(
    '/v1/apps/:app',
    {
      preHandler: guard(ctx, 'read'),
      schema: {
        tags: ['apps'],
        security,
        params: z.object({ app: appRef }),
        response: { 200: appDto },
      },
    },
    async (req) => toDto(await requireApp(ctx, principalOf(req).orgId, req.params.app)),
  );

  r.patch(
    '/v1/apps/:app',
    {
      preHandler: guard(ctx, 'write'),
      schema: {
        tags: ['apps'],
        security,
        params: z.object({ app: appRef }),
        body: z.object({ name: z.string().trim().min(1).max(200) }),
        response: { 200: appDto },
      },
    },
    async (req) => {
      const p = principalOf(req);
      const existing = await requireApp(ctx, p.orgId, req.params.app);
      return withTx(ctx.pool, async (tx) => {
        const row = await renameApp(tx, p.orgId, existing.id, req.body.name);
        if (!row) throw notFound('application');
        await recordAudit(tx, p.orgId, p.actorId, 'app.updated', `app:${row.id}`);
        return toDto(row);
      });
    },
  );

  r.delete(
    '/v1/apps/:app',
    {
      preHandler: guard(ctx, 'write'),
      schema: { tags: ['apps'], security, params: z.object({ app: appRef }) },
    },
    async (req, reply) => {
      const p = principalOf(req);
      const existing = await requireApp(ctx, p.orgId, req.params.app);
      await withTx(ctx.pool, async (tx) => {
        if (!(await deleteApp(tx, p.orgId, existing.id))) throw notFound('application');
        await recordAudit(tx, p.orgId, p.actorId, 'app.deleted', `app:${existing.id}`);
      });
      return reply.code(204).send();
    },
  );
}
