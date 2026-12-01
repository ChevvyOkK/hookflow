import type { FastifyInstance } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { guard, principalOf, type Ctx } from '../auth.js';
import { withTx } from '../db.js';
import { conflict, forbidden, notFound } from '../errors.js';
import { decodeCursor, encodeCursor, pageQuery, toPage } from '../pagination.js';
import { findUserByEmail } from '../repos/accounts.js';
import { recordAudit } from '../repos/audit.js';
import {
  addMember,
  countOwnersForUpdate,
  getMember,
  listMembers,
  removeMember,
  setMemberRole,
} from '../repos/members.js';
import { can, type Role } from '../security/rbac.js';

const role = z.enum(['owner', 'admin', 'viewer']);
const memberDto = z.object({ user_id: z.string(), email: z.string(), role });
const security: Array<Record<string, string[]>> = [{ cookieAuth: [] }, { bearerAuth: [] }];

export function memberRoutes(app: FastifyInstance, ctx: Ctx): void {
  const r = app.withTypeProvider<ZodTypeProvider>();

  function requireOwnerIfTouchingOwners(actorRole: Role, ...roles: Role[]): void {
    if (roles.includes('owner') && !can(actorRole, 'grant_owner')) {
      throw forbidden('Only an owner can grant, change or remove the owner role');
    }
  }

  r.get(
    '/v1/members',
    {
      preHandler: guard(ctx, 'read'),
      schema: {
        tags: ['members'],
        security,
        querystring: z.object(pageQuery),
        response: {
          200: z.object({ data: z.array(memberDto), next_cursor: z.string().nullable() }),
        },
      },
    },
    async (req) => {
      const { orgId } = principalOf(req);
      const after = decodeCursor(req.query.cursor, 1)?.[0] as string | undefined;
      const rows = await listMembers(ctx.pool, orgId, req.query.limit, after);
      return toPage(
        rows,
        req.query.limit,
        (m) => m,
        (m) => encodeCursor([m.user_id]),
      );
    },
  );

  r.post(
    '/v1/members',
    {
      preHandler: guard(ctx, 'manage_members', { sessionOnly: true }),
      schema: {
        tags: ['members'],
        security,
        summary: 'Add an existing user to the organization',
        body: z.object({ email: z.email(), role }),
        response: { 201: memberDto },
      },
    },
    async (req, reply) => {
      const p = principalOf(req);
      requireOwnerIfTouchingOwners(p.role, req.body.role);
      const user = await findUserByEmail(ctx.pool, req.body.email);
      if (!user) throw notFound('user');
      const member = await withTx(ctx.pool, async (tx) => {
        if (!(await addMember(tx, p.orgId, user.id, req.body.role))) {
          throw conflict('The user is already a member');
        }
        await recordAudit(
          tx,
          p.orgId,
          p.actorId,
          'member.added',
          `user:${user.id}:${req.body.role}`,
        );
        return { user_id: user.id, email: user.email, role: req.body.role };
      });
      return reply.code(201).send(member);
    },
  );

  r.patch(
    '/v1/members/:userId',
    {
      preHandler: guard(ctx, 'manage_members', { sessionOnly: true }),
      schema: {
        tags: ['members'],
        security,
        params: z.object({ userId: z.uuid() }),
        body: z.object({ role }),
        response: { 200: memberDto },
      },
    },
    async (req) => {
      const p = principalOf(req);
      return withTx(ctx.pool, async (tx) => {
        const owners = await countOwnersForUpdate(tx, p.orgId);
        const member = await getMember(tx, p.orgId, req.params.userId);
        if (!member) throw notFound('member');
        requireOwnerIfTouchingOwners(p.role, req.body.role, member.role);
        if (member.role === 'owner' && req.body.role !== 'owner' && owners <= 1) {
          throw conflict('An organization must keep at least one owner');
        }
        await setMemberRole(tx, p.orgId, member.user_id, req.body.role);
        await recordAudit(
          tx,
          p.orgId,
          p.actorId,
          'member.role_changed',
          `user:${member.user_id}:${member.role}->${req.body.role}`,
        );
        return { ...member, role: req.body.role };
      });
    },
  );

  r.delete(
    '/v1/members/:userId',
    {
      preHandler: guard(ctx, 'manage_members', { sessionOnly: true }),
      schema: { tags: ['members'], security, params: z.object({ userId: z.uuid() }) },
    },
    async (req, reply) => {
      const p = principalOf(req);
      await withTx(ctx.pool, async (tx) => {
        const owners = await countOwnersForUpdate(tx, p.orgId);
        const member = await getMember(tx, p.orgId, req.params.userId);
        if (!member) throw notFound('member');
        requireOwnerIfTouchingOwners(p.role, member.role);
        if (member.role === 'owner' && owners <= 1) {
          throw conflict('An organization must keep at least one owner');
        }
        await removeMember(tx, p.orgId, member.user_id);
        await recordAudit(tx, p.orgId, p.actorId, 'member.removed', `user:${member.user_id}`);
      });
      return reply.code(204).send();
    },
  );
}
