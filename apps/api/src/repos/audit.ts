import type { Db } from '../db.js';

export interface AuditRow {
  id: string;
  actor_id: string | null;
  action: string;
  target: string | null;
  at: Date;
}

export async function recordAudit(
  db: Db,
  orgId: string,
  actorId: string | null,
  action: string,
  target?: string,
): Promise<void> {
  await db.query(
    'INSERT INTO audit_log (org_id, actor_id, action, target) VALUES ($1, $2, $3, $4)',
    [orgId, actorId, action, target ?? null],
  );
}

export async function listAudit(
  db: Db,
  orgId: string,
  limit: number,
  beforeId?: string,
): Promise<AuditRow[]> {
  const { rows } = await db.query<AuditRow>(
    `SELECT id::text, actor_id, action, target, at
       FROM audit_log
      WHERE org_id = $1 AND ($2::bigint IS NULL OR id < $2::bigint)
      ORDER BY id DESC
      LIMIT $3`,
    [orgId, beforeId ?? null, limit + 1],
  );
  return rows;
}
