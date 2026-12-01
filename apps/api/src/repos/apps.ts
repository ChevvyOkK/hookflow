import type { Db } from '../db.js';

export interface AppRow {
  id: string;
  name: string;
  uid: string;
  created_at: Date;
  cursor_ts: string;
}

const COLUMNS = 'a.id, a.name, a.uid, a.created_at, a.created_at::text AS cursor_ts';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A route's `:app` is either the application's uuid or its caller-chosen uid. */
export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export async function createApp(
  db: Db,
  orgId: string,
  name: string,
  uid: string,
): Promise<AppRow | undefined> {
  const { rows } = await db.query<AppRow>(
    `INSERT INTO applications AS a (org_id, name, uid) VALUES ($1, $2, $3)
     ON CONFLICT (org_id, uid) DO NOTHING
     RETURNING ${COLUMNS}`,
    [orgId, name, uid],
  );
  return rows[0];
}

export async function getApp(db: Db, orgId: string, ref: string): Promise<AppRow | undefined> {
  const { rows } = await db.query<AppRow>(
    `SELECT ${COLUMNS} FROM applications a
      WHERE a.org_id = $1 AND (a.uid = $2 OR a.id = $3::uuid)
      ORDER BY (a.id = $3::uuid) DESC NULLS LAST
      LIMIT 1`,
    [orgId, ref, isUuid(ref) ? ref : null],
  );
  return rows[0];
}

export async function listApps(
  db: Db,
  orgId: string,
  limit: number,
  after?: { ts: string; id: string },
): Promise<AppRow[]> {
  const { rows } = await db.query<AppRow>(
    `SELECT ${COLUMNS} FROM applications a
      WHERE a.org_id = $1
        AND ($2::timestamptz IS NULL OR (a.created_at, a.id) < ($2::timestamptz, $3::uuid))
      ORDER BY a.created_at DESC, a.id DESC
      LIMIT $4`,
    [orgId, after?.ts ?? null, after?.id ?? null, limit + 1],
  );
  return rows;
}

export async function renameApp(
  db: Db,
  orgId: string,
  id: string,
  name: string,
): Promise<AppRow | undefined> {
  const { rows } = await db.query<AppRow>(
    `UPDATE applications a SET name = $3 WHERE a.org_id = $1 AND a.id = $2 RETURNING ${COLUMNS}`,
    [orgId, id, name],
  );
  return rows[0];
}

export async function deleteApp(db: Db, orgId: string, id: string): Promise<boolean> {
  const { rowCount } = await db.query('DELETE FROM applications WHERE org_id = $1 AND id = $2', [
    orgId,
    id,
  ]);
  return rowCount === 1;
}
