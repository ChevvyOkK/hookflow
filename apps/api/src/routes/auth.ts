import type { FastifyInstance, FastifyReply } from 'fastify';
import type { ZodTypeProvider } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { SESSION_COOKIE, authenticated, principalOf, type Ctx } from '../auth.js';
import { isUniqueViolation, withTx } from '../db.js';
import { conflict, forbidden, unauthorized } from '../errors.js';
import {
  createOrganization,
  createSession,
  createUser,
  deleteSession,
  findOrganization,
  findUserByEmail,
  findUserById,
  listOrganizationsOfUser,
} from '../repos/accounts.js';
import { addMember } from '../repos/members.js';
import { recordAudit } from '../repos/audit.js';
import { generateSessionToken, sha256 } from '../security/tokens.js';

const email = z.email().max(320);
const sessionResponse = z.object({
  user: z.object({ id: z.string(), email: z.string() }),
  org: z.object({ id: z.string(), name: z.string() }),
  role: z.enum(['owner', 'admin', 'viewer']),
});

export function authRoutes(app: FastifyInstance, ctx: Ctx): void {
  const r = app.withTypeProvider<ZodTypeProvider>();

  function setSessionCookie(reply: FastifyReply, token: string): void {
    reply.setCookie(SESSION_COOKIE, token, {
      httpOnly: true,
      sameSite: 'lax',
      secure: ctx.cookieSecure,
      path: '/',
      maxAge: Math.floor(ctx.sessionTtlMs / 1000),
    });
  }

  r.post(
    '/v1/auth/signup',
    {
      schema: {
        tags: ['auth'],
        summary: 'Create a user and an organization they own; signs the user in',
        body: z.object({
          email,
          password: z.string().min(10).max(200),
          orgName: z.string().trim().min(1).max(200),
        }),
        response: { 201: sessionResponse },
      },
    },
    async (req, reply) => {
      const passwordHash = await ctx.hasher.hash(req.body.password);
      const { token, hash } = generateSessionToken();
      const result = await withTx(ctx.pool, async (tx) => {
        const user = await createUser(tx, req.body.email, passwordHash);
        const org = await createOrganization(tx, req.body.orgName);
        await addMember(tx, org.id, user.id, 'owner');
        await createSession(tx, hash, user.id, org.id, ctx.sessionTtlMs);
        await recordAudit(tx, org.id, user.id, 'org.created', `org:${org.id}`);
        return { user, org };
      }).catch((err: unknown) => {
        if (isUniqueViolation(err)) throw conflict('Email is already registered');
        throw err;
      });
      setSessionCookie(reply, token);
      return reply.code(201).send({
        user: { id: result.user.id, email: result.user.email },
        org: result.org,
        role: 'owner' as const,
      });
    },
  );

  r.post(
    '/v1/auth/login',
    {
      schema: {
        tags: ['auth'],
        summary: 'Sign in with email and password; sets an httpOnly session cookie',
        body: z.object({ email, password: z.string().min(1).max(200), orgId: z.uuid().optional() }),
        response: { 200: sessionResponse },
      },
    },
    async (req, reply) => {
      const user = await findUserByEmail(ctx.pool, req.body.email);
      if (!user) {
        await ctx.hasher.verifyDummy(req.body.password);
        throw unauthorized('Invalid email or password');
      }
      if (!(await ctx.hasher.verify(user.password_hash, req.body.password))) {
        throw unauthorized('Invalid email or password');
      }
      const orgs = await listOrganizationsOfUser(ctx.pool, user.id);
      const chosen = req.body.orgId ? orgs.find((o) => o.id === req.body.orgId) : orgs[0];
      if (!chosen) throw forbidden('The user is not a member of that organization');
      const { token, hash } = generateSessionToken();
      await createSession(ctx.pool, hash, user.id, chosen.id, ctx.sessionTtlMs);
      setSessionCookie(reply, token);
      return {
        user: { id: user.id, email: user.email },
        org: { id: chosen.id, name: chosen.name },
        role: chosen.role,
      };
    },
  );

  r.post(
    '/v1/auth/logout',
    { schema: { tags: ['auth'], summary: 'End the current session' } },
    async (req, reply) => {
      const cookie = req.cookies[SESSION_COOKIE];
      if (cookie) await deleteSession(ctx.pool, sha256(cookie));
      reply.clearCookie(SESSION_COOKIE, { path: '/' });
      return reply.code(204).send();
    },
  );

  r.get(
    '/v1/auth/me',
    {
      preHandler: authenticated(ctx),
      schema: {
        tags: ['auth'],
        summary: 'Who is calling: session user or API key, organization and role',
        security: [{ cookieAuth: [] as string[] }, { bearerAuth: [] as string[] }] as Array<
          Record<string, string[]>
        >,
      },
    },
    async (req) => {
      const p = principalOf(req);
      const org = await findOrganization(ctx.pool, p.orgId);
      const user = p.kind === 'session' ? await findUserById(ctx.pool, p.userId) : undefined;
      return {
        kind: p.kind,
        org,
        role: p.role,
        user: user ?? null,
        api_key_id: p.kind === 'api_key' ? p.keyId : null,
      };
    },
  );
}
