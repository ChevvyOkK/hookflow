import { notifyOutbox } from '@hookflow/core';
import type { Db } from '../db.js';
import type { DeliveryRow } from './messages.js';

export type RetryOutcome =
  | { kind: 'not-found' }
  | { kind: 'not-failed'; status: string }
  | { kind: 'endpoint-disabled' }
  | { kind: 'queued'; delivery: DeliveryRow };

/**
 * Manual retry of a failed delivery: back to pending with a fresh attempt budget, plus one outbox row so the relay
 * puts it on the queue. Runs in the caller's transaction; the row lock keeps two simultaneous clicks from queueing it twice.
 * attempt_count restarts at 0 (it counts attempts of the current cycle); the attempts table keeps the whole history.
 */
export async function requestRetry(db: Db, orgId: string, id: string): Promise<RetryOutcome> {
  const found = await db.query<{ status: string; message_id: string; disabled_at: Date | null }>(
    `SELECT d.status, d.message_id, e.disabled_at
       FROM deliveries d
       JOIN messages m ON m.id = d.message_id
       JOIN applications a ON a.id = m.app_id
       JOIN endpoints e ON e.id = d.endpoint_id
      WHERE a.org_id = $1 AND d.id = $2
        FOR UPDATE OF d`,
    [orgId, id],
  );
  const row = found.rows[0];
  if (!row) return { kind: 'not-found' };
  if (row.status !== 'failed') return { kind: 'not-failed', status: row.status };
  if (row.disabled_at) return { kind: 'endpoint-disabled' };

  const { rows } = await db.query<DeliveryRow>(
    `UPDATE deliveries SET status = 'pending', attempt_count = 0, next_attempt_at = NULL
      WHERE id = $1
      RETURNING id, endpoint_id, status, attempt_count, next_attempt_at`,
    [id],
  );
  await db.query('INSERT INTO outbox (message_id, delivery_id) VALUES ($1, $2)', [
    row.message_id,
    id,
  ]);
  await notifyOutbox(db);
  return { kind: 'queued', delivery: rows[0] as DeliveryRow };
}

export interface AttemptRow {
  id: string;
  delivery_id: string;
  endpoint_id: string;
  started_at: Date;
  duration_ms: number | null;
  response_status: number | null;
  response_body: string | null;
  error: string | null;
}

/** Attempts of every delivery of a message, oldest first. */
export async function listAttempts(
  db: Db,
  orgId: string,
  messageId: string,
  limit: number,
  afterId?: string,
): Promise<AttemptRow[]> {
  const { rows } = await db.query<AttemptRow>(
    `SELECT t.id::text, t.delivery_id, d.endpoint_id, t.started_at, t.duration_ms,
            t.response_status, t.response_body, t.error
       FROM attempts t
       JOIN deliveries d ON d.id = t.delivery_id
       JOIN messages m ON m.id = d.message_id
       JOIN applications a ON a.id = m.app_id
      WHERE a.org_id = $1 AND m.id = $2 AND ($3::bigint IS NULL OR t.id > $3::bigint)
      ORDER BY t.id
      LIMIT $4`,
    [orgId, messageId, afterId ?? null, limit + 1],
  );
  return rows;
}
