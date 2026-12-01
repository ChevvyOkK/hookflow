import type { Db } from '../db.js';

export interface EndpointRow {
  id: string;
  app_id: string;
  url: string;
  event_filter: string[];
  disabled_at: Date | null;
  rate_limit: number | null;
  created_at: Date;
  cursor_ts: string;
}

// Every statement joins applications on org_id, so an endpoint of another organization is simply not found.
const COLUMNS =
  'e.id, e.app_id, e.url, e.event_filter, e.disabled_at, e.rate_limit, e.created_at, e.created_at::text AS cursor_ts';

export async function createEndpoint(
  db: Db,
  orgId: string,
  appId: string,
  input: { url: string; eventFilter: string[]; rateLimit: number | null; secret: Buffer },
): Promise<EndpointRow | undefined> {
  const { rows } = await db.query<EndpointRow>(
    `INSERT INTO endpoints AS e (app_id, url, secret, event_filter, rate_limit)
     SELECT a.id, $3, $4, $5, $6 FROM applications a WHERE a.id = $2 AND a.org_id = $1
     RETURNING ${COLUMNS}`,
    [orgId, appId, input.url, input.secret, input.eventFilter, input.rateLimit],
  );
  return rows[0];
}

export async function getEndpoint(
  db: Db,
  orgId: string,
  appId: string,
  id: string,
): Promise<EndpointRow | undefined> {
  const { rows } = await db.query<EndpointRow>(
    `SELECT ${COLUMNS} FROM endpoints e JOIN applications a ON a.id = e.app_id
      WHERE a.org_id = $1 AND a.id = $2 AND e.id = $3`,
    [orgId, appId, id],
  );
  return rows[0];
}

export async function listEndpoints(
  db: Db,
  orgId: string,
  appId: string,
  limit: number,
  after?: { ts: string; id: string },
): Promise<EndpointRow[]> {
  const { rows } = await db.query<EndpointRow>(
    `SELECT ${COLUMNS} FROM endpoints e JOIN applications a ON a.id = e.app_id
      WHERE a.org_id = $1 AND a.id = $2
        AND ($3::timestamptz IS NULL OR (e.created_at, e.id) < ($3::timestamptz, $4::uuid))
      ORDER BY e.created_at DESC, e.id DESC
      LIMIT $5`,
    [orgId, appId, after?.ts ?? null, after?.id ?? null, limit + 1],
  );
  return rows;
}

export interface EndpointPatch {
  url?: string;
  eventFilter?: string[];
  rateLimit?: number | null;
  /** true disables, false re-enables (and resets the failure counters). */
  disabled?: boolean;
}

export async function updateEndpoint(
  db: Db,
  orgId: string,
  appId: string,
  id: string,
  patch: EndpointPatch,
): Promise<EndpointRow | undefined> {
  const { rows } = await db.query<EndpointRow>(
    `UPDATE endpoints e SET
        url          = COALESCE($4, e.url),
        event_filter = COALESCE($5, e.event_filter),
        rate_limit   = CASE WHEN $6::boolean THEN $7 ELSE e.rate_limit END,
        disabled_at  = CASE WHEN $8::boolean IS NULL THEN e.disabled_at
                            WHEN $8::boolean THEN COALESCE(e.disabled_at, now())
                            ELSE NULL END,
        -- Re-enabling forgives the failure streak that caused the auto-disable.
        consecutive_failures = CASE WHEN $8::boolean IS FALSE THEN 0 ELSE e.consecutive_failures END,
        first_failure_at     = CASE WHEN $8::boolean IS FALSE THEN NULL ELSE e.first_failure_at END
       FROM applications a
      WHERE a.id = e.app_id AND a.org_id = $1 AND a.id = $2 AND e.id = $3
      RETURNING ${COLUMNS}`,
    [
      orgId,
      appId,
      id,
      patch.url ?? null,
      patch.eventFilter ?? null,
      patch.rateLimit !== undefined,
      patch.rateLimit ?? null,
      patch.disabled ?? null,
    ],
  );
  return rows[0];
}

export async function deleteEndpoint(
  db: Db,
  orgId: string,
  appId: string,
  id: string,
): Promise<boolean> {
  const { rowCount } = await db.query(
    `DELETE FROM endpoints e USING applications a
      WHERE a.id = e.app_id AND a.org_id = $1 AND a.id = $2 AND e.id = $3`,
    [orgId, appId, id],
  );
  return rowCount === 1;
}

export async function replaceEndpointSecret(
  db: Db,
  orgId: string,
  appId: string,
  id: string,
  secret: Buffer,
): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE endpoints e SET secret = $4 FROM applications a
      WHERE a.id = e.app_id AND a.org_id = $1 AND a.id = $2 AND e.id = $3`,
    [orgId, appId, id, secret],
  );
  return rowCount === 1;
}
