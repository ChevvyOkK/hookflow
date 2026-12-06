import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OUTBOX_CHANNEL,
  WakeSignal,
  startOutboxListener,
  type ListenerClient,
} from './relayWake.js';

const silent = { info: () => undefined, error: () => undefined };

describe('WakeSignal', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('times out when nobody wakes it', async () => {
    const wake = new WakeSignal();
    const result = wake.wait(1500, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(1499);
    let settled = false;
    void result.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBe('timeout');
  });

  it('wakes a sleeping wait at once, long before the timeout', async () => {
    const wake = new WakeSignal();
    const result = wake.wait(60_000, new AbortController().signal);
    wake.wake();
    expect(await result).toBe('wake');
  });

  it('remembers a wake-up that arrives while the relay is busy, and coalesces a burst into one', async () => {
    const wake = new WakeSignal();
    wake.wake();
    wake.wake();
    wake.wake();
    const signal = new AbortController().signal;
    expect(await wake.wait(60_000, signal)).toBe('wake');
    const second = wake.wait(100, signal);
    await vi.advanceTimersByTimeAsync(100);
    expect(await second).toBe('timeout');
  });

  it('clear() drops wake-ups from before the pass that is starting', async () => {
    const wake = new WakeSignal();
    wake.wake();
    wake.clear();
    const result = wake.wait(100, new AbortController().signal);
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toBe('timeout');
  });

  it('returns on abort', async () => {
    const wake = new WakeSignal();
    const abort = new AbortController();
    const result = wake.wait(60_000, abort.signal);
    abort.abort();
    expect(await result).toBe('abort');
    expect(await wake.wait(10, abort.signal)).toBe('abort');
  });
});

class FakeClient extends EventEmitter implements ListenerClient {
  queries: string[] = [];
  ended = false;
  constructor(private readonly failConnect = false) {
    super();
  }
  async connect(): Promise<void> {
    if (this.failConnect) throw new Error('connection refused');
  }
  async query(sql: string): Promise<void> {
    this.queries.push(sql);
  }
  async end(): Promise<void> {
    this.ended = true;
  }
}

describe('startOutboxListener', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const make = (clients: FakeClient[], abort: AbortController) => {
    const events = { notified: 0, connected: 0 };
    const created: FakeClient[] = [];
    const listener = startOutboxListener(
      {
        connectionString: 'postgres://unused',
        logger: silent,
        onNotify: () => events.notified++,
        onConnected: () => events.connected++,
        createClient: () => {
          const c = clients[created.length] ?? new FakeClient();
          created.push(c);
          return c;
        },
        reconnectMinMs: 100,
        reconnectMaxMs: 400,
      },
      abort.signal,
    );
    return { listener, events, created };
  };

  it('listens, forwards notifications of its channel only, and reports the connection', async () => {
    const abort = new AbortController();
    const { listener, events, created } = make([], abort);
    await vi.advanceTimersByTimeAsync(0);
    expect(created[0]?.queries).toEqual([`LISTEN ${OUTBOX_CHANNEL}`]);
    expect(listener.isConnected()).toBe(true);
    expect(events.connected).toBe(1);
    created[0]?.emit('notification', { channel: OUTBOX_CHANNEL });
    created[0]?.emit('notification', { channel: 'something_else' });
    expect(events.notified).toBe(1);
    abort.abort();
    await listener.done;
    expect(listener.isConnected()).toBe(false);
    expect(created[0]?.ended).toBe(true);
  });

  it('reconnects after the connection drops and asks for a catch-up poll each time', async () => {
    const abort = new AbortController();
    const { listener, events, created } = make([], abort);
    await vi.advanceTimersByTimeAsync(0);
    created[0]?.emit('error', new Error('terminating connection due to administrator command'));
    await vi.advanceTimersByTimeAsync(0);
    expect(listener.isConnected()).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(created).toHaveLength(2);
    expect(listener.isConnected()).toBe(true);
    expect(events.connected).toBe(2);
    abort.abort();
    await listener.done;
  });

  it('backs off exponentially while the server is unreachable, up to a cap', async () => {
    const abort = new AbortController();
    const failing = Array.from({ length: 6 }, () => new FakeClient(true));
    const { listener, events, created } = make(failing, abort);
    await vi.advanceTimersByTimeAsync(0);
    expect(created).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(100); // 2nd attempt after 100 ms
    expect(created).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(199); // 3rd needs 200 ms
    expect(created).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(created).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(400); // 400 ms (cap)
    expect(created).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(400); // stays at the cap
    expect(created).toHaveLength(5);
    expect(events.connected).toBe(0);
    abort.abort();
    await listener.done;
  });
});
