import { performance } from 'node:perf_hooks';
import { OUTBOX_CHANNEL, runRelay } from '@hookflow/core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { RecordingPublisher } from './broker.js';
import {
  createApplication,
  createEndpointFor,
  databaseUrl,
  registerEventType,
  sendMessage,
  signup,
  startApi,
  type TestEnv,
} from './helpers.js';

// M8: the relay wakes on LISTEN/NOTIFY instead of waiting for its poll. Polls are set far beyond every timeout below,
// so a passing test cannot be explained by polling, except where it says otherwise.
const NEVER_POLL_MS = 60_000;
const silent = { info: () => undefined, error: () => undefined };

let env: TestEnv;
let target: { cookie: string; appId: string };
beforeAll(async () => {
  env = await startApi();
  const owner = await signup(env.app, 'Notify Org');
  const application = await createApplication(env.app, owner.cookie);
  await createEndpointFor(env.app, owner.cookie, application.id);
  await registerEventType(env.app, owner.cookie, 'notify.test');
  target = { cookie: owner.cookie, appId: application.id };
});
afterAll(() => env.close());

const running: { abort: AbortController; done: Promise<void> }[] = [];
afterEach(async () => {
  const stopped = running.splice(0);
  for (const r of stopped) r.abort.abort();
  await Promise.all(stopped.map((r) => r.done));
});

async function waitFor(what: string, check: () => Promise<boolean> | boolean, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Backends currently in LISTEN state on the outbox channel. */
async function listenerPids(): Promise<number[]> {
  const { rows } = await env.pool.query<{ pid: number }>(
    `SELECT pid FROM pg_stat_activity
      WHERE datname = current_database() AND state = 'idle' AND query = $1 ORDER BY pid`,
    [`LISTEN ${OUTBOX_CHANNEL}`],
  );
  return rows.map((r) => r.pid);
}

function startRelay(recorder: RecordingPublisher, batchSize?: number) {
  const abort = new AbortController();
  const done = runRelay(
    {
      pool: env.pool,
      publisher: recorder,
      logger: silent,
      idleMs: NEVER_POLL_MS,
      fallbackPollMs: NEVER_POLL_MS,
      batchSize,
      listen: { connectionString: databaseUrl },
    },
    abort.signal,
  );
  running.push({ abort, done });
  return { abort, done };
}

const send = (n: number) => sendMessage(env.app, target.cookie, target.appId, 'notify.test', { n });

describe('outbox relay wake-up', () => {
  it('publishes a new message without waiting for the poll interval', async () => {
    await env.pool.query('TRUNCATE outbox CASCADE');
    const recorder = new RecordingPublisher();
    startRelay(recorder);
    await waitFor('the listener to be connected', async () => (await listenerPids()).length >= 1);
    // The first pass (after connecting) is over before we measure.
    await new Promise((r) => setTimeout(r, 300));

    const samples: number[] = [];
    for (let i = 0; i < 5; i++) {
      const before = recorder.published.length;
      const started = performance.now();
      expect((await send(i)).status).toBe(201);
      await waitFor('the message to be published', () => recorder.published.length > before, 3000);
      samples.push(performance.now() - started);
    }
    // The poll interval is 60 s; waking by notification takes milliseconds. 1 s leaves room for a loaded CI runner.
    expect(Math.max(...samples)).toBeLessThan(1000);
    expect(new Set(recorder.published).size).toBe(5);
  });

  it('reconnects after the listener connection is killed and still publishes everything', async () => {
    await env.pool.query('TRUNCATE outbox CASCADE');
    const recorder = new RecordingPublisher();
    startRelay(recorder);
    await waitFor('the listener to be connected', async () => (await listenerPids()).length === 1);
    const [oldPid] = await listenerPids();

    await env.pool.query('SELECT pg_terminate_backend($1)', [oldPid]);
    // Messages committed while the listener is down or coming back: notifications sent before LISTEN is active
    // again are lost, the catch-up poll after the reconnect must find these rows.
    const responses = await Promise.all(Array.from({ length: 20 }, (_, i) => send(i)));
    expect(responses.every((r) => r.status === 201)).toBe(true);

    await waitFor('a new listener connection', async () => {
      const pids = await listenerPids();
      return pids.length === 1 && pids[0] !== oldPid;
    });
    await waitFor('all 20 rows to be published', () => recorder.published.length >= 20, 8000);
    expect(new Set(recorder.published).size).toBe(20);

    // And the new connection works: a later message arrives by notification, not by poll.
    const before = recorder.published.length;
    expect((await send(99)).status).toBe(201);
    await waitFor(
      'the message after the reconnect',
      () => recorder.published.length > before,
      3000,
    );
  });

  it('50 concurrent relays with listeners still publish every row exactly once', async () => {
    await env.pool.query('TRUNCATE outbox CASCADE');
    const recorder = new RecordingPublisher();
    for (let i = 0; i < 50; i++) startRelay(recorder, 3);
    await waitFor(
      'all listeners to be connected',
      async () => (await listenerPids()).length === 50,
      15_000,
    );

    const responses = await Promise.all(Array.from({ length: 100 }, (_, i) => send(i)));
    expect(responses.every((r) => r.status === 201)).toBe(true);
    await waitFor('100 rows to be published', () => recorder.published.length >= 100, 10_000);
    // Give a duplicate publication time to show up before asserting there is none.
    await new Promise((r) => setTimeout(r, 500));

    const { rows } = await env.pool.query<{ delivery_id: string }>(
      'SELECT delivery_id FROM outbox ORDER BY id',
    );
    expect(rows).toHaveLength(100);
    expect(recorder.published).toHaveLength(100);
    expect([...recorder.published].sort()).toEqual(rows.map((r) => r.delivery_id).sort());
    const open = await env.pool.query('SELECT 1 FROM outbox WHERE published_at IS NULL');
    expect(open.rowCount).toBe(0);
  });
});
