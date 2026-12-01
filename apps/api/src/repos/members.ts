import type { Db } from '../db.js';
import type { Role } from '../security/rbac.js';

export interface MemberRow {
  user_id: string;
  email: string;
  role: Role;
}

export async function addMember(
  db: Db,
  orgId: string,
  userId: string,
  role: Role,
): Promise<boolean> {
  const { rowCount } = await db.query(
    'INSERT INTO memberships (org_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
    [orgId, userId, role],
  );
  return rowCount === 1;
}

export async function listMembers(
  db: Db,
  orgId: string,
  limit: number,
  after?: string,
): Promise<MemberRow[]> {
  const { rows } = await db.query<MemberRow>(
    `SELECT m.user_id, u.email::text AS email, m.role
       FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.org_id = $1 AND ($2::uuid IS NULL OR m.user_id > $2::uuid)
      ORDER BY m.user_id
      LIMIT $3`,
    [orgId, after ?? null, limit + 1],
  );
  return rows;
}

export async function getMember(
  db: Db,
  orgId: string,
  userId: string,
): Promise<MemberRow | undefined> {
  const { rows } = await db.query<MemberRow>(
    `SELECT m.user_id, u.email::text AS email, m.role
       FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.org_id = $1 AND m.user_id = $2`,
    [orgId, userId],
  );
  return rows[0];
}

/** Locks the owner rows so two concurrent "demote the last owner" requests cannot both pass the check. */
export async function countOwnersForUpdate(db: Db, orgId: string): Promise<number> {
  const { rows } = await db.query<{ user_id: string }>(
    "SELECT user_id FROM memberships WHERE org_id = $1 AND role = 'owner' FOR UPDATE",
    [orgId],
  );
  return rows.length;
}

export async function setMemberRole(
  db: Db,
  orgId: string,
  userId: string,
  role: Role,
): Promise<void> {
  await db.query('UPDATE memberships SET role = $3 WHERE org_id = $1 AND user_id = $2', [
    orgId,
    userId,
    role,
  ]);
}

/** Removes the membership and ends that user's sessions in this organization. */
export async function removeMember(db: Db, orgId: string, userId: string): Promise<void> {
  await db.query('DELETE FROM memberships WHERE org_id = $1 AND user_id = $2', [orgId, userId]);
  await db.query('DELETE FROM sessions WHERE org_id = $1 AND user_id = $2', [orgId, userId]);
}
