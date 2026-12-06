import type pg from 'pg';
import type { Publisher } from './publisher.js';
import { WakeSignal, startOutboxListener, type ListenerClient } from './relayWake.js';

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
  /**
   * Pause between passes when the outbox is empty and nobody is listening for notifications
   * (no `listen` option, or the listener connection is down).
   */
  idleMs?: number;
  /** Pause between passes while the listener is connected: only a safety net for missed notifications. */
  fallbackPollMs?: number;
  /** Pause after a failed pass (broker down). */
  errorBackoffMs?: number;
  batchSize?: number;
  /** Wake on `NOTIFY` from the intake transaction. Needs its own connection, so the connection string is passed. */
  listen?: { connectionString: string; createClient?: () => ListenerClient };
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

/**
 * Publishes the outbox until the signal aborts. With `listen` it wakes the moment a transaction that added outbox
 * rows commits, and polls every `fallbackPollMs` anyway (missed notifications, listener reconnects, rows left by
 * a crashed relay). A broker outage only delays publishing; nothing is lost.
 */
export async function runRelay(options: RelayOptions, signal: AbortSignal): Promise<void> {
  const {
    pool,
    publisher,
    logger,
    idleMs = 200,
    fallbackPollMs = 1500,
    errorBackoffMs = 1000,
    batchSize,
    listen,
  } = options;
  const wake = new WakeSignal();
  const listener = listen
    ? startOutboxListener(
        {
          connectionString: listen.connectionString,
          createClient: listen.createClient,
          logger,
          onNotify: () => wake.wake(),
          // Right after (re)connecting: poll once for everything committed while nobody was listening.
          onConnected: () => wake.wake(),
        },
        signal,
      )
    : undefined;

  try {
    while (!signal.aborted) {
      // Wake-ups from before this pass are covered by it; one arriving during it makes the next wait return at once.
      wake.clear();
      try {
        const published = await relayOnce(pool, publisher, batchSize);
        if (published > 0) {
          logger.info({ published }, 'outbox rows published');
          continue;
        }
        await wake.wait(listener?.isConnected() ? fallbackPollMs : idleMs, signal);
      } catch (err) {
        logger.error({ err }, 'outbox relay pass failed, will retry');
        await sleep(errorBackoffMs, signal);
      }
    }
  } finally {
    await listener?.done;
  }
}
