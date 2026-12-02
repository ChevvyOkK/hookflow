import type { Db } from '../db.js';

export interface ApiKeyRow {
  id: string;
  prefix: string;
  created_at: Date;
  last_used_at: Date | null;
  revoked_at: Date | null;
}

export async function createApiKey(
  db: Db,
  orgId: string,
  prefix: string,
  keyHash: Buffer,
): Promise<ApiKeyRow> {
  const { rows } = await db.query<ApiKeyRow>(
    `INSERT INTO api_keys (org_id, prefix, key_hash) VALUES ($1, $2, $3)
     RETURNING id, prefix, created_at, last_used_at, revoked_at`,
    [orgId, prefix, keyHash],
  );
  return rows[0] as ApiKeyRow;
}

export async function listApiKeys(db: Db, orgId: string): Promise<ApiKeyRow[]> {
  const { rows } = await db.query<ApiKeyRow>(
    `SELECT id, prefix, created_at, last_used_at, revoked_at
       FROM api_keys WHERE org_id = $1 ORDER BY created_at DESC, id`,
    [orgId],
  );
  return rows;
}

/** Returns the key prefix, or undefined when the key does not exist in this organization. Revoking twice is fine. */
export async function revokeApiKey(db: Db, orgId: string, id: string): Promise<string | undefined> {
  const { rows } = await db.query<{ prefix: string }>(
    `UPDATE api_keys SET revoked_at = COALESCE(revoked_at, now())
      WHERE org_id = $1 AND id = $2 RETURNING prefix`,
    [orgId, id],
  );
  return rows[0]?.prefix;
}
