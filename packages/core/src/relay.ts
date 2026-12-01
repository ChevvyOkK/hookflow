import type pg from 'pg';
import type { Publisher } from './publisher.js';

export const DELIVERY_ROUTING_KEY = 'delivery';

export interface RelayLogger {
  info(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

interface OutboxRow {
  id: string;
  delivery_id: string;
}

/**
 * Publishes one batch of unpublished outbox rows and marks them published, all in one transaction.
 *
 * `FOR UPDATE SKIP LOCKED` lets any number of relays run side by side: a row locked by one relay is invisible
 * to the others, so each row is claimed by exactly one of them at a time. If publishing fails, the transaction
 * rolls back and the rows stay unpublished for the next pass. A relay that dies after the broker confirmed but
 * before COMMIT makes the row visible again, so the guarantee is at-least-once; consumers deduplicate on delivery
 * state (see the worker).
 *
 * Returns the number of rows published.
 */
export async function relayOnce(
  pool: pg.Pool,
  publisher: Publisher,
  batchSize = 100,
): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query<OutboxRow>(
      `SELECT id, delivery_id
         FROM outbox
        WHERE published_at IS NULL
        ORDER BY id
        LIMIT $1
          FOR UPDATE SKIP LOCKED`,
      [batchSize],
    );
    if (rows.length === 0) {
      await client.query('COMMIT');
      return 0;
    }
    for (const row of rows) {
      await publisher.publish(
        DELIVERY_ROUTING_KEY,
        Buffer.from(JSON.stringify({ deliveryId: row.delivery_id })),
        {
          messageId: row.delivery_id,
        },
      );
    }
    await client.query('UPDATE outbox SET published_at = now() WHERE id = ANY($1::bigint[])', [
      rows.map((r) => r.id),
    ]);
    await client.query('COMMIT');
    return rows.length;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export interface RelayOptions {
  pool: pg.Pool;
  publisher: Publisher;
  logger: RelayLogger;
  /** Pause between passes when the outbox is empty. */
  idleMs?: number;
  /** Pause after a failed pass (broker down). */
  errorBackoffMs?: number;
  batchSize?: number;
}

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done);
  });

/** Polls the outbox until the signal aborts. A broker outage only delays publishing; nothing is lost. */
export async function runRelay(options: RelayOptions, signal: AbortSignal): Promise<void> {
  const { pool, publisher, logger, idleMs = 200, errorBackoffMs = 1000, batchSize } = options;
  while (!signal.aborted) {
    try {
      const published = await relayOnce(pool, publisher, batchSize);
      if (published > 0) {
        logger.info({ published }, 'outbox rows published');
        continue;
      }
      await sleep(idleMs, signal);
    } catch (err) {
      logger.error({ err }, 'outbox relay pass failed, will retry');
      await sleep(errorBackoffMs, signal);
    }
  }
}
