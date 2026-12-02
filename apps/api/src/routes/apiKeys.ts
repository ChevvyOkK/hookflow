import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { guard, principalOf, type Ctx } from '../auth.js';
import { withTx } from '../db.js';
import { notFound } from '../errors.js';
import { decodeCursor, encodeCursor, pageQuery, toPage } from '../pagination.js';
import { createApiKey, listApiKeys, revokeApiKey } from '../repos/apiKeys.js';
import { listAudit, recordAudit } from '../repos/audit.js';
import { generateApiKey } from '../security/tokens.js';

const security: Array<Record<string, string[]>> = [{ cookieAuth: [] }, { bearerAuth: [] }];
const iso = (d: Date | null): string | null => (d ? d.toISOString() : null);

export function apiKeyRoutes(app: FastifyInstance, ctx: Ctx): void {
  const r = app.withTypeProvider<ZodTypeProvider>();

  r.post(
    '/v1/api-keys',
    {
      preHandler: guard(ctx, 'manage_keys', { sessionOnly: true }),
      schema: {
        tags: ['api-keys'],
        security,
        summary:
          'Create an API key. The full key is shown exactly once; only its SHA-256 is stored',
        response: {
          201: z.object({
            id: z.string(),
            prefix: z.string(),
            key: z.string(),
            created_at: z.string(),
          }),
        },
      },
    },
    async (req, reply) => {
      const p = principalOf(req);
      const generated = generateApiKey();
      const row = await withTx(ctx.pool, async (tx) => {
        const created = await createApiKey(tx, p.orgId, generated.prefix, generated.hash);
        await recordAudit(tx, p.orgId, p.actorId, 'api_key.created', `api_key:${created.id}`);
        return created;
      });
      return reply.code(201).send({
        id: row.id,
        prefix: row.prefix,
        key: generated.key,
        created_at: row.created_at.toISOString(),
      });
    },
  );

  r.get(
    '/v1/api-keys',
    {
      preHandler: guard(ctx, 'manage_keys'),
      schema: {
        tags: ['api-keys'],
        security,
        response: {
          200: z.object({
            data: z.array(
              z.object({
                id: z.string(),
                prefix: z.string(),
                created_at: z.string(),
                last_used_at: z.string().nullable(),
                revoked_at: z.string().nullable(),
              }),
            ),
          }),
        },
      },
    },
    async (req) => {
      const { orgId } = principalOf(req);
      const rows = await listApiKeys(ctx.pool, orgId);
      return {
        data: rows.map((k) => ({
          id: k.id,
          prefix: k.prefix,
          created_at: k.created_at.toISOString(),
          last_used_at: iso(k.last_used_at),
          revoked_at: iso(k.revoked_at),
        })),
      };
    },
  );

  r.delete(
    '/v1/api-keys/:id',
    {
      preHandler: guard(ctx, 'manage_keys', { sessionOnly: true }),
      schema: { tags: ['api-keys'], security, params: z.object({ id: z.uuid() }) },
    },
    async (req, reply) => {
      const p = principalOf(req);
      const prefix = await withTx(ctx.pool, async (tx) => {
        const revoked = await revokeApiKey(tx, p.orgId, req.params.id);
        if (!revoked) throw notFound('API key');
        await recordAudit(tx, p.orgId, p.actorId, 'api_key.revoked', `api_key:${req.params.id}`);
        return revoked;
      });
      // After COMMIT: until the tombstone is written a cached copy could still authenticate for up to its TTL.
      await ctx.keyCache?.markRevoked(prefix);
      return reply.code(204).send();
    },
  );

  r.get(
    '/v1/audit-log',
    {
      preHandler: guard(ctx, 'read_audit'),
      schema: {
        tags: ['audit'],
        security,
        querystring: z.object(pageQuery),
        response: {
          200: z.object({
            data: z.array(
              z.object({
                id: z.string(),
                actor_id: z.string().nullable(),
                action: z.string(),
                target: z.string().nullable(),
                at: z.string(),
              }),
            ),
            next_cursor: z.string().nullable(),
          }),
        },
      },
    },
    async (req) => {
      const { orgId } = principalOf(req);
      const before = decodeCursor(req.query.cursor, 1)?.[0] as string | undefined;
      const rows = await listAudit(ctx.pool, orgId, req.query.limit, before);
      return toPage(
        rows,
        req.query.limit,
        (a) => ({ ...a, at: a.at.toISOString() }),
        (a) => encodeCursor([a.id]),
      );
    },
  );
}
