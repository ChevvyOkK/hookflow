import type { Db } from '../db.js';

export interface EventTypeRow {
  name: string;
  schema: unknown;
}

export async function createEventType(
  db: Db,
  orgId: string,
  name: string,
  schema: unknown,
): Promise<EventTypeRow | undefined> {
  const { rows } = await db.query<EventTypeRow>(
    `INSERT INTO event_types (org_id, name, schema) VALUES ($1, $2, $3::jsonb)
     ON CONFLICT (org_id, name) DO NOTHING
     RETURNING name, schema`,
    [orgId, name, JSON.stringify(schema)],
  );
  return rows[0];
}

export async function getEventType(
  db: Db,
  orgId: string,
  name: string,
): Promise<EventTypeRow | undefined> {
  const { rows } = await db.query<EventTypeRow>(
    'SELECT name, schema FROM event_types WHERE org_id = $1 AND name = $2',
    [orgId, name],
  );
  return rows[0];
}

export async function listEventTypes(
  db: Db,
  orgId: string,
  limit: number,
  afterName?: string,
): Promise<EventTypeRow[]> {
  const { rows } = await db.query<EventTypeRow>(
    `SELECT name, schema FROM event_types
      WHERE org_id = $1 AND ($2::text IS NULL OR name > $2)
      ORDER BY name LIMIT $3`,
    [orgId, afterName ?? null, limit + 1],
  );
  return rows;
}
