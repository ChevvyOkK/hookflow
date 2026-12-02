import type { FastifyReply, FastifyRequest, preHandlerAsyncHookHandler } from 'fastify';
import type { SsrfGuard } from '@hookflow/core';
import type pg from 'pg';
import type { ApiKeyCache } from './apiKeyCache.js';
import { forbidden, unauthorized } from './errors.js';
import {
  findApiKeyByPrefix,
  findSession,
  touchApiKey,
  type ApiKeyAuthRow,
} from './repos/accounts.js';
import type { PasswordHasher } from './security/passwords.js';
import { can, type Permission, type Role } from './security/rbac.js';
import { parseApiKey, secretMatches, sha256 } from './security/tokens.js';

export const SESSION_COOKIE = 'hf_session';

/** Everything route handlers need from the outside world. */
export interface Ctx {
  pool: pg.Pool;
  hasher: PasswordHasher;
  sessionTtlMs: number;
  cookieSecure: boolean;
  /** AES-256 key for endpoint signing secrets at rest. */
  encryptionKey: Buffer;
  /** Validates endpoint URLs (SSRF policy, DNS resolution). */
  urlGuard: SsrfGuard;
  /** Optional Redis cache in front of the API key lookup; without it every lookup goes to Postgres. */
  keyCache?: ApiKeyCache;
}

export type Principal =
  | { kind: 'session'; orgId: string; role: Role; userId: string; actorId: string }
  // An API key acts as an admin of its organization, but cannot manage keys or members (see guard()).
  | { kind: 'api_key'; orgId: string; role: Role; keyId: string; actorId: string };

declare module 'fastify' {
  interface FastifyRequest {
    principal?: Principal;
  }
}

/** Cache first; Postgres is the source of truth. A revoked key is never served from the cache (see ApiKeyCache). */
async function lookupApiKey(ctx: Ctx, prefix: string): Promise<ApiKeyAuthRow | undefined> {
  const cached = await ctx.keyCache?.get(prefix);
  if (cached === 'revoked') return undefined;
  if (cached) return { ...cached, revoked_at: null };
  const row = await findApiKeyByPrefix(ctx.pool, prefix);
  if (row && !row.revoked_at) await ctx.keyCache?.set(prefix, row);
  return row;
}

async function authenticate(ctx: Ctx, req: FastifyRequest): Promise<Principal> {
  const header = req.headers.authorization;
  if (header !== undefined) {
    const [scheme, token] = header.split(' ');
    const parsed = scheme?.toLowerCase() === 'bearer' && token ? parseApiKey(token) : null;
    if (!parsed) throw unauthorized('Malformed API key');
    const row = await lookupApiKey(ctx, parsed.prefix);
    // Constant-time compare of digests; a missing key still hashes so both paths cost the same.
    const ok = row
      ? secretMatches(parsed.secret, row.key_hash)
      : secretMatches(parsed.secret, sha256('x'));
    if (!row || !ok || row.revoked_at) throw unauthorized('Invalid API key');
    if (!ctx.keyCache || (await ctx.keyCache.shouldTouch(row.id)))
      await touchApiKey(ctx.pool, row.id);
    return { kind: 'api_key', orgId: row.org_id, role: 'admin', keyId: row.id, actorId: row.id };
  }

  const cookie = req.cookies[SESSION_COOKIE];
  if (!cookie) throw unauthorized();
  const session = await findSession(ctx.pool, sha256(cookie));
  if (!session) throw unauthorized('Session expired or invalid');
  return { kind: 'session', ...session, actorId: session.userId };
}

export interface GuardOptions {
  /** Operations that change who can access the organization are not available to API keys. */
  sessionOnly?: boolean;
}

/** preHandler: authenticates the request, then checks the role's permission. 401 before 403. */
export function guard(
  ctx: Ctx,
  permission: Permission,
  options: GuardOptions = {},
): preHandlerAsyncHookHandler {
  return async (req: FastifyRequest, _reply: FastifyReply) => {
    const principal = await authenticate(ctx, req);
    if (options.sessionOnly && principal.kind !== 'session') {
      throw forbidden('This action requires a signed-in user, not an API key');
    }
    if (!can(principal.role, permission)) throw forbidden();
    req.principal = principal;
  };
}

/** For handlers behind guard(): the authenticated principal. */
export function principalOf(req: FastifyRequest): Principal {
  if (!req.principal) throw unauthorized();
  return req.principal;
}

/** Authenticates without a permission check (e.g. /v1/auth/me). */
export function authenticated(ctx: Ctx): preHandlerAsyncHookHandler {
  return async (req) => {
    req.principal = await authenticate(ctx, req);
  };
}
