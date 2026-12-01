import type { Db } from '../db.js';
import type { Role } from '../security/rbac.js';

// Repositories in this file are NOT tenant-scoped: they run before an organization is known
// (sign-up, login, authentication of a cookie or API key). Every other repository file requires orgId.

export interface UserRow {
  id: string;
  email: string;
  password_hash: string;
}

export async function createUser(db: Db, email: string, passwordHash: string): Promise<UserRow> {
  const { rows } = await db.query<UserRow>(
    'INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email, password_hash',
    [email, passwordHash],
  );
  return rows[0] as UserRow;
}

export async function findUserByEmail(db: Db, email: string): Promise<UserRow | undefined> {
  const { rows } = await db.query<UserRow>(
    'SELECT id, email, password_hash FROM users WHERE email = $1',
    [email],
  );
  return rows[0];
}

export async function findUserById(
  db: Db,
  id: string,
): Promise<{ id: string; email: string } | undefined> {
  const { rows } = await db.query<{ id: string; email: string }>(
    'SELECT id, email FROM users WHERE id = $1',
    [id],
  );
  return rows[0];
}

export async function createOrganization(
  db: Db,
  name: string,
): Promise<{ id: string; name: string }> {
  const { rows } = await db.query<{ id: string; name: string }>(
    'INSERT INTO organizations (name) VALUES ($1) RETURNING id, name',
    [name],
  );
  return rows[0] as { id: string; name: string };
}

export async function findOrganization(
  db: Db,
  id: string,
): Promise<{ id: string; name: string } | undefined> {
  const { rows } = await db.query<{ id: string; name: string }>(
    'SELECT id, name FROM organizations WHERE id = $1',
    [id],
  );
  return rows[0];
}

/** The user's organizations, oldest first; the first one is the default at login. */
export async function listOrganizationsOfUser(
  db: Db,
  userId: string,
): Promise<Array<{ id: string; name: string; role: Role }>> {
  const { rows } = await db.query<{ id: string; name: string; role: Role }>(
    `SELECT o.id, o.name, m.role
       FROM memberships m JOIN organizations o ON o.id = m.org_id
      WHERE m.user_id = $1
      ORDER BY o.created_at, o.id`,
    [userId],
  );
  return rows;
}

export interface SessionPrincipal {
  userId: string;
  orgId: string;
  role: Role;
}

export async function createSession(
  db: Db,
  tokenHash: Buffer,
  userId: string,
  orgId: string,
  ttlMs: number,
): Promise<void> {
  await db.query(
    `INSERT INTO sessions (token_hash, user_id, org_id, expires_at)
     VALUES ($1, $2, $3, now() + ($4 * interval '1 millisecond'))`,
    [tokenHash, userId, orgId, ttlMs],
  );
}

/**
 * Resolves a session cookie to user, organization and CURRENT role. The role comes from memberships at every
 * request, so removing or demoting a member takes effect immediately; the session row alone grants nothing.
 */
export async function findSession(
  db: Db,
  tokenHash: Buffer,
): Promise<SessionPrincipal | undefined> {
  const { rows } = await db.query<{ user_id: string; org_id: string; role: Role }>(
    `SELECT s.user_id, s.org_id, m.role
       FROM sessions s
       JOIN memberships m ON m.user_id = s.user_id AND m.org_id = s.org_id
      WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [tokenHash],
  );
  const row = rows[0];
  return row ? { userId: row.user_id, orgId: row.org_id, role: row.role } : undefined;
}

export async function deleteSession(db: Db, tokenHash: Buffer): Promise<void> {
  await db.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);
}

export interface ApiKeyAuthRow {
  id: string;
  org_id: string;
  key_hash: Buffer;
  revoked_at: Date | null;
}

export async function findApiKeyByPrefix(
  db: Db,
  prefix: string,
): Promise<ApiKeyAuthRow | undefined> {
  const { rows } = await db.query<ApiKeyAuthRow>(
    'SELECT id, org_id, key_hash, revoked_at FROM api_keys WHERE prefix = $1',
    [prefix],
  );
  return rows[0];
}

/** Written at most once a minute per key so authentication does not turn every request into a row update. */
export async function touchApiKey(db: Db, id: string): Promise<void> {
  await db.query(
    `UPDATE api_keys SET last_used_at = now()
      WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`,
    [id],
  );
}
