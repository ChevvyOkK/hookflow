import { notifyOutbox } from '@hookflow/core';
import type { Db } from '../db.js';

export interface MessageRow {
  id: string;
  app_id: string;
  event_type: string;
  payload: unknown;
  idempotency_key: string | null;
  created_at: Date;
  cursor_ts: string;
  /** Only set by listMessages: worst delivery status of the message ('none' without deliveries). */
  delivery_status?: 'none' | 'pending' | 'succeeded' | 'failed';
}

const COLUMNS =
  'm.id, m.app_id, m.event_type, m.payload, m.idempotency_key, m.created_at, m.created_at::text AS cursor_ts';

export type InsertOutcome =
  | { created: true; message: MessageRow; deliveries: number }
  | { created: false; message: MessageRow; deliveries: number; sameContent: boolean };

/**
 * Accepts a message: message row, one delivery per subscribed enabled endpoint, and one outbox row per delivery.
 * Must run inside the caller's transaction so all of it commits (or none of it does).
 *
 * The unique constraint (app_id, idempotency_key) makes a repeated key a no-op: concurrent requests with the same key
 * serialize on the unique index, the loser inserts nothing and gets the winner's message back.
 */
export async function insertMessage(
  db: Db,
  orgId: string,
  appId: string,
  input: { eventType: string; payload: unknown; idempotencyKey: string | null },
): Promise<InsertOutcome | undefined> {
  const payload = JSON.stringify(input.payload);
  const inserted = await db.query<MessageRow>(
    `INSERT INTO messages AS m (app_id, event_type, payload, idempotency_key)
     SELECT a.id, $3, $4::jsonb, $5 FROM applications a WHERE a.id = $2 AND a.org_id = $1
     ON CONFLICT (app_id, idempotency_key) DO NOTHING
     RETURNING ${COLUMNS}`,
    [orgId, appId, input.eventType, payload, input.idempotencyKey],
  );
  const created = inserted.rows[0];
  if (created) {
    const fan = await db.query<{ n: string }>(
      `WITH d AS (
         INSERT INTO deliveries (message_id, endpoint_id)
         SELECT $1, e.id FROM endpoints e
          WHERE e.app_id = $2 AND e.disabled_at IS NULL
            AND (e.event_filter = '{}' OR $3 = ANY (e.event_filter))
         RETURNING id
       ), o AS (
         INSERT INTO outbox (message_id, delivery_id) SELECT $1, id FROM d RETURNING 1
       )
       SELECT count(*)::text AS n FROM o`,
      [created.id, appId, input.eventType],
    );
    const deliveries = Number(fan.rows[0]?.n ?? 0);
    // Delivered to the relay only when this transaction commits, so it never wakes up for rows it cannot see yet.
    if (deliveries > 0) await notifyOutbox(db);
    return { created: true, message: created, deliveries };
  }

  const existing = await db.query<MessageRow & { same: boolean; deliveries: string }>(
    `SELECT ${COLUMNS},
            (m.event_type = $3 AND m.payload = $4::jsonb) AS same,
            (SELECT count(*) FROM deliveries d WHERE d.message_id = m.id)::text AS deliveries
       FROM messages m JOIN applications a ON a.id = m.app_id
      WHERE a.org_id = $1 AND m.app_id = $2 AND m.idempotency_key = $5`,
    [orgId, appId, input.eventType, payload, input.idempotencyKey],
  );
  const row = existing.rows[0];
  if (!row) return undefined; // the application does not exist in this organization
  return {
    created: false,
    message: row,
    deliveries: Number(row.deliveries),
    sameContent: row.same,
  };
}

export async function getMessage(
  db: Db,
  orgId: string,
  id: string,
): Promise<MessageRow | undefined> {
  const { rows } = await db.query<MessageRow>(
    `SELECT ${COLUMNS} FROM messages m JOIN applications a ON a.id = m.app_id
      WHERE a.org_id = $1 AND m.id = $2`,
    [orgId, id],
  );
  return rows[0];
}

export interface MessageFilter {
  status?: 'pending' | 'succeeded' | 'failed';
  eventType?: string;
}

export async function listMessages(
  db: Db,
  orgId: string,
  appId: string,
  filter: MessageFilter,
  limit: number,
  after?: { ts: string; id: string },
): Promise<MessageRow[]> {
  const { rows } = await db.query<MessageRow>(
    `SELECT ${COLUMNS},
            (SELECT CASE
                        WHEN count(*) = 0 THEN 'none'
                        WHEN bool_or(d.status = 'failed') THEN 'failed'
                        WHEN bool_or(d.status = 'pending') THEN 'pending'
                        ELSE 'succeeded' END
                        FROM deliveries d WHERE d.message_id = m.id) AS delivery_status
       FROM messages m JOIN applications a ON a.id = m.app_id
      WHERE a.org_id = $1 AND a.id = $2
        AND ($3::text IS NULL OR m.event_type = $3)
        AND ($4::text IS NULL OR EXISTS (
              SELECT 1 FROM deliveries d WHERE d.message_id = m.id AND d.status = $4))
        AND ($5::timestamptz IS NULL OR (m.created_at, m.id) < ($5::timestamptz, $6::uuid))
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT $7`,
    [
      orgId,
      appId,
      filter.eventType ?? null,
      filter.status ?? null,
      after?.ts ?? null,
      after?.id ?? null,
      limit + 1,
    ],
  );
  return rows;
}

export interface DeliveryRow {
  id: string;
  endpoint_id: string;
  status: 'pending' | 'succeeded' | 'failed';
  attempt_count: number;
  next_attempt_at: Date | null;
}

export async function listDeliveriesOfMessage(
  db: Db,
  orgId: string,
  messageId: string,
): Promise<DeliveryRow[]> {
  const { rows } = await db.query<DeliveryRow>(
    `SELECT d.id, d.endpoint_id, d.status, d.attempt_count, d.next_attempt_at
       FROM deliveries d
       JOIN messages m ON m.id = d.message_id
       JOIN applications a ON a.id = m.app_id
      WHERE a.org_id = $1 AND m.id = $2
      ORDER BY d.id`,
    [orgId, messageId],
  );
  return rows;
}
