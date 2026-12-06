import { EventEmitter } from 'node:events';
import pg from 'pg';
import type { RelayLogger } from './relay.js';

/** Channel the intake transaction notifies on. The payload is always empty: a wake-up carries no data. */
export const OUTBOX_CHANNEL = 'hookflow_outbox';

/**
 * Queues a NOTIFY on the caller's transaction. PostgreSQL delivers it only if that transaction commits, and
 * collapses identical notifications of one transaction into one, so a burst inside one transaction costs one wake-up.
 */
export async function notifyOutbox(db: {
  query(sql: string, values?: unknown[]): Promise<unknown>;
}): Promise<void> {
  await db.query('SELECT pg_notify($1, $2)', [OUTBOX_CHANNEL, '']);
}

export type WaitResult = 'wake' | 'timeout' | 'abort';

/**
 * Lets the relay sleep until a timeout or an explicit wake-up, whichever comes first.
 *
 * A wake-up that arrives while the relay is busy is remembered, so the next wait returns at once. Any number
 * of wake-ups before that count as one: bursts coalesce, the relay's batch query takes everything that is there.
 */
export class WakeSignal {
  private pending = false;
  private release: (() => void) | undefined;

  wake(): void {
    this.pending = true;
    this.release?.();
  }

  /** Forget wake-ups from before a pass started: that pass already sees the rows they announced. */
  clear(): void {
    this.pending = false;
  }

  wait(ms: number, signal: AbortSignal): Promise<WaitResult> {
    if (signal.aborted) return Promise.resolve('abort');
    if (this.pending) {
      this.pending = false;
      return Promise.resolve('wake');
    }
    return new Promise((resolve) => {
      const finish = (result: WaitResult): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        this.release = undefined;
        if (result === 'wake') this.pending = false;
        resolve(result);
      };
      const onAbort = (): void => finish('abort');
      const timer = setTimeout(() => finish('timeout'), ms);
      signal.addEventListener('abort', onAbort);
      this.release = () => finish('wake');
    });
  }
}

/** The part of pg.Client the listener uses; tests substitute a fake. */
export interface ListenerClient extends EventEmitter {
  connect(): Promise<unknown>;
  query(sql: string): Promise<unknown>;
  end(): Promise<void>;
}

export interface OutboxListenerOptions {
  connectionString: string;
  logger: RelayLogger;
  /** Called for every notification. */
  onNotify(): void;
  /** Called after every successful (re)connect, once LISTEN is active: the caller should poll to catch up. */
  onConnected(): void;
  createClient?: () => ListenerClient;
  reconnectMinMs?: number;
  reconnectMaxMs?: number;
}

export interface OutboxListener {
  isConnected(): boolean;
  /** Resolves after the signal aborts and the connection is closed. */
  done: Promise<void>;
}

const pause = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(finish, ms);
    function finish(): void {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    }
    signal.addEventListener('abort', finish);
  });

/**
 * Keeps one dedicated connection in LISTEN state. It cannot come from the pool: a listening connection must stay
 * open for as long as the relay runs. When it drops (server restart, pg_terminate_backend, network) the listener
 * reconnects with exponential backoff and reports `onConnected` so the relay polls once for whatever it missed.
 * Notifications sent while no connection was listening are gone for good; that is what the fallback poll is for.
 */
export function startOutboxListener(
  options: OutboxListenerOptions,
  signal: AbortSignal,
): OutboxListener {
  const {
    connectionString,
    logger,
    onNotify,
    onConnected,
    reconnectMinMs = 250,
    reconnectMaxMs = 5000,
    createClient = () =>
      new pg.Client({ connectionString, keepAlive: true }) as unknown as ListenerClient,
  } = options;
  let connected = false;

  async function loop(): Promise<void> {
    let delay = reconnectMinMs;
    while (!signal.aborted) {
      const client = createClient();
      let markLost!: () => void;
      const lost = new Promise<void>((resolve) => (markLost = resolve));
      // Handlers stay attached after a failure: a late 'error' on a dead client must not crash the process.
      client.on('error', (err: Error) => {
        logger.error({ err }, 'outbox listener connection error');
        markLost();
      });
      client.on('end', markLost);
      client.on('notification', (msg: { channel: string }) => {
        if (msg.channel === OUTBOX_CHANNEL) onNotify();
      });
      const aborted = new Promise<void>((resolve) =>
        signal.addEventListener('abort', () => resolve(), { once: true }),
      );
      try {
        await Promise.race([client.connect(), lost.then(() => Promise.reject(new Error('lost')))]);
        await client.query(`LISTEN ${OUTBOX_CHANNEL}`);
        connected = true;
        delay = reconnectMinMs;
        logger.info({}, 'outbox listener connected');
        onConnected();
        await Promise.race([lost, aborted]);
        if (!signal.aborted) logger.error({}, 'outbox listener connection lost, reconnecting');
      } catch (err) {
        if (!signal.aborted) logger.error({ err }, 'outbox listener could not connect');
      } finally {
        connected = false;
        await Promise.race([client.end().catch(() => undefined), pause(2000, signal)]);
      }
      if (signal.aborted) break;
      await pause(delay, signal);
      delay = Math.min(delay * 2, reconnectMaxMs);
    }
  }

  return { isConnected: () => connected, done: loop() };
}
