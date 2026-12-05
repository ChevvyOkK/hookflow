import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { AmqpPublisher, RETRY_DELAYS_MS, createSsrfGuard, relayOnce } from '@hookflow/core';
import type { Publisher, PublishOptions } from '@hookflow/core';
import { SignatureError, verify } from '@hookflow/sdk';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { processDelivery, type DeliveryDeps } from '../apps/worker/src/delivery.js';
import { RecordingPublisher, drainQueue, hasBroker, purgeAllQueues, deadQueue } from './broker.js';
import {
  addMemberWithRole,
  call,
  createApplication,
  createEndpointFor,
  databaseUrl,
  rabbitUrl,
  registerEventType,
  sendMessage,
  signup,
  startApi,
  type Account,
  type TestEnv,
} from './helpers.js';
import { respond, startReceiver, waitFor, type Receiver } from './receiver.js';

let env: TestEnv;
beforeAll(async () => {
  env = await startApi();
});
afterAll(() => env.close());

interface Published {
  routingKey: string;
  body: Record<string, unknown>;
  options?: PublishOptions;
}

/** Captures every publication; only routing keys accepted by `forward` also reach the real broker. */
class CapturingPublisher implements Publisher {
  readonly published: Published[] = [];
  constructor(
    private readonly inner?: Publisher,
    private readonly forward: (routingKey: string) => boolean = () => false,
    private readonly onPublish?: () => Promise<void>,
  ) {}
  async publish(routingKey: string, body: Buffer, options?: PublishOptions): Promise<void> {
    await this.onPublish?.();
    if (this.inner && this.forward(routingKey)) await this.inner.publish(routingKey, body, options);
    this.published.push({ routingKey, body: JSON.parse(body.toString()), options });
  }
  async close(): Promise<void> {
    await this.inner?.close();
  }
}

const count = async (sql: string, params: unknown[] = []): Promise<number> =>
  Number((await env.pool.query<{ n: string }>(sql, params)).rows[0]?.n);

interface Fixture {
  org: Account;
  appId: string;
  endpointId: string;
  secret: string;
}

let eventTypeCounter = 0;
async function fixture(
  url: string,
  orgName = 'Delivery Org',
): Promise<Fixture & { send: () => Promise<string> }> {
  const org = await signup(env.app, orgName);
  const application = await createApplication(env.app, org.cookie);
  const endpoint = await createEndpointFor(env.app, org.cookie, application.id, url);
  const eventType = `order.created${eventTypeCounter++}`;
  await registerEventType(env.app, org.cookie, eventType);
  const send = async (): Promise<string> => {
    const res = await sendMessage(env.app, org.cookie, application.id, eventType, {
      order: 42,
      items: ['a', 'b'],
    });
    expect(res.status).toBe(201);
    return res.body.id as string;
  };
  return { org, appId: application.id, endpointId: endpoint.id, secret: endpoint.secret, send };
}

const deliveryOf = async (messageId: string): Promise<string> =>
  (
    await env.pool.query<{ id: string }>('SELECT id FROM deliveries WHERE message_id = $1', [
      messageId,
    ])
  ).rows[0]?.id as string;

const deliveryRow = async (id: string) =>
  (
    await env.pool.query<{ status: string; attempt_count: number }>(
      'SELECT status, attempt_count FROM deliveries WHERE id = $1',
      [id],
    )
  ).rows[0] as { status: string; attempt_count: number };

function deps(publisher: Publisher, overrides: Partial<DeliveryDeps> = {}): DeliveryDeps {
  return {
    pool: env.pool,
    publisher,
    encryptionKey: env.encryptionKey,
    timeoutMs: 3000,
    autoDisableThreshold: 3,
    guard: createSsrfGuard({ allowInsecure: true }),
    ...overrides,
  };
}

describe('delivery worker logic', () => {
  let receiver: Receiver | undefined;
  afterEach(async () => {
    await receiver?.close();
    receiver = undefined;
  });

  it('signs the request: the TypeScript SDK verifies it, and rejects a wrong secret or a tampered body', async () => {
    receiver = await startReceiver(respond(200));
    const fx = await fixture(receiver.url);
    const messageId = await fx.send();
    const deliveryId = await deliveryOf(messageId);

    const result = await processDelivery(deps(new CapturingPublisher()), deliveryId);
    expect(result).toEqual({ kind: 'succeeded', attempt: 1 });

    const hit = receiver.hits[0];
    expect(hit).toBeDefined();
    if (!hit) return;
    expect(hit.headers['webhook-id']).toBe(messageId);
    expect(Number(hit.headers['webhook-timestamp'])).toBeGreaterThan(Date.now() / 1000 - 30);
    expect(hit.headers['webhook-signature']).toMatch(/^v1,/);
    expect(hit.headers['content-type']).toBe('application/json');

    expect(() => verify(fx.secret, hit.headers, hit.body)).not.toThrow();
    expect(() =>
      verify(`whsec_${Buffer.alloc(32, 1).toString('base64')}`, hit.headers, hit.body),
    ).toThrow(SignatureError);
    expect(() => verify(fx.secret, hit.headers, hit.body.replace('42', '43'))).toThrow(
      SignatureError,
    );

    expect(JSON.parse(hit.body)).toMatchObject({
      id: messageId,
      data: { order: 42, items: ['a', 'b'] },
    });
    expect(await deliveryRow(deliveryId)).toEqual({ status: 'succeeded', attempt_count: 1 });
    const attempt = (
      await env.pool.query('SELECT * FROM attempts WHERE delivery_id = $1', [deliveryId])
    ).rows;
    expect(attempt).toHaveLength(1);
    expect(attempt[0]).toMatchObject({ response_status: 200, response_body: 'ok', error: null });
  });

  it('uses the new secret after rotation', async () => {
    receiver = await startReceiver(respond(200));
    const fx = await fixture(receiver.url);
    const rotated = await call(env.app, {
      method: 'POST',
      url: `/v1/apps/${fx.appId}/endpoints/${fx.endpointId}/rotate-secret`,
      cookie: fx.org.cookie,
    });
    await processDelivery(deps(new CapturingPublisher()), await deliveryOf(await fx.send()));
    const hit = receiver.hits[0];
    if (!hit) throw new Error('no request received');
    expect(() => verify(rotated.body.secret, hit.headers, hit.body)).not.toThrow();
    expect(() => verify(fx.secret, hit.headers, hit.body)).toThrow(SignatureError);
  });

  it('receiver returns 500: retries along 5s, 5m, 30m, 2h, 5h, 10h, then fails the delivery and dead-letters it', async () => {
    if (hasBroker) await purgeAllQueues();
    receiver = await startReceiver(respond(500, 'upstream exploded'));
    const fx = await fixture(receiver.url);
    const deliveryId = await deliveryOf(await fx.send());
    // Only the dead letter reaches the real broker; retry messages would otherwise sit in long TTL queues.
    const real = hasBroker ? new AmqpPublisher(rabbitUrl) : undefined;
    const publisher = new CapturingPublisher(real, (k) => k === 'dead');

    const kinds: string[] = [];
    for (let i = 0; i < 7; i++)
      kinds.push((await processDelivery(deps(publisher), deliveryId)).kind);
    expect(kinds).toEqual([...Array(6).fill('retry-scheduled'), 'dead']);

    const retries = publisher.published.filter((p) => p.routingKey.startsWith('retry.'));
    expect(retries.map((p) => p.routingKey)).toEqual(
      RETRY_DELAYS_MS.map((d) => `retry.${d.label}`),
    );
    retries.forEach((p, i) => {
      const base = RETRY_DELAYS_MS[i]?.ms ?? 0;
      const expiration = p.options?.expirationMs ?? 0;
      expect(expiration).toBeLessThanOrEqual(base);
      expect(expiration).toBeGreaterThanOrEqual(Math.floor(base * 0.8));
    });
    const dead = publisher.published.filter((p) => p.routingKey === 'dead');
    expect(dead).toHaveLength(1);
    expect(dead[0]?.body).toMatchObject({ deliveryId, attempts: 7, lastStatus: 500 });

    expect(await deliveryRow(deliveryId)).toEqual({ status: 'failed', attempt_count: 7 });
    const attempts = (
      await env.pool.query<{ response_status: number; response_body: string }>(
        'SELECT response_status, response_body FROM attempts WHERE delivery_id = $1 ORDER BY id',
        [deliveryId],
      )
    ).rows;
    expect(attempts).toHaveLength(7);
    expect(
      attempts.every((a) => a.response_status === 500 && a.response_body === 'upstream exploded'),
    ).toBe(true);
    expect(receiver.hits).toHaveLength(7);

    // A duplicate queue message for the finished delivery does nothing.
    expect(await processDelivery(deps(publisher), deliveryId)).toEqual({
      kind: 'skipped',
      reason: 'not-pending',
    });
    expect(receiver.hits).toHaveLength(7);

    if (real) {
      const queued = await drainQueue(deadQueue);
      expect(queued.map((b) => (JSON.parse(b) as { deliveryId: string }).deliveryId)).toEqual([
        deliveryId,
      ]);
      await real.close();
    }
  });

  it('commits the attempt before publishing the follow-up (and so before the ack that follows)', async () => {
    receiver = await startReceiver(respond(500));
    const fx = await fixture(receiver.url);
    const deliveryId = await deliveryOf(await fx.send());
    let attemptsSeenAtPublish = -1;
    const publisher = new CapturingPublisher(
      undefined,
      () => false,
      async () => {
        // A separate connection sees only committed data.
        attemptsSeenAtPublish = await count(
          'SELECT count(*)::text AS n FROM attempts WHERE delivery_id = $1',
          [deliveryId],
        );
      },
    );
    await processDelivery(deps(publisher), deliveryId);
    expect(attemptsSeenAtPublish).toBe(1);
  });

  it('records a timeout when the receiver never answers', async () => {
    receiver = await startReceiver(() => undefined);
    const fx = await fixture(receiver.url);
    const deliveryId = await deliveryOf(await fx.send());
    const started = Date.now();
    const result = await processDelivery(
      deps(new CapturingPublisher(), { timeoutMs: 300 }),
      deliveryId,
    );
    expect(result.kind).toBe('retry-scheduled');
    expect(Date.now() - started).toBeLessThan(3000);
    const row = (
      await env.pool.query('SELECT response_status, error FROM attempts WHERE delivery_id = $1', [
        deliveryId,
      ])
    ).rows[0];
    expect(row).toEqual({ response_status: null, error: 'timeout after 300 ms' });
  });

  it('keeps only the first 4 KB of a large response body', async () => {
    receiver = await startReceiver(respond(500, 'y'.repeat(50_000)));
    const fx = await fixture(receiver.url);
    const deliveryId = await deliveryOf(await fx.send());
    await processDelivery(deps(new CapturingPublisher()), deliveryId);
    const row = (
      await env.pool.query<{ response_body: string }>(
        'SELECT response_body FROM attempts WHERE delivery_id = $1',
        [deliveryId],
      )
    ).rows[0];
    expect(row?.response_body).toHaveLength(4096);
  });

  it('does not follow redirects and counts them as failures', async () => {
    receiver = await startReceiver((hit, res) => {
      if (hit.path === '/hook') {
        res.statusCode = 302;
        res.setHeader('location', '/elsewhere');
        res.end();
      } else res.end('should not be requested');
    });
    const fx = await fixture(receiver.url);
    const deliveryId = await deliveryOf(await fx.send());
    const result = await processDelivery(deps(new CapturingPublisher()), deliveryId);
    expect(result.kind).toBe('retry-scheduled');
    expect(receiver.hits.map((h) => h.path)).toEqual(['/hook']);
  });

  it('disables an endpoint after 3 consecutive failed messages, and new messages skip it', async () => {
    receiver = await startReceiver(respond(500));
    const fx = await fixture(receiver.url);
    const publisher = new CapturingPublisher();
    for (let i = 0; i < 3; i++) {
      const deliveryId = await deliveryOf(await fx.send());
      await env.pool.query('UPDATE deliveries SET attempt_count = 6 WHERE id = $1', [deliveryId]); // one attempt left
      expect((await processDelivery(deps(publisher), deliveryId)).kind).toBe('dead');
      const ep = (
        await env.pool.query(
          'SELECT disabled_at, consecutive_failures FROM endpoints WHERE id = $1',
          [fx.endpointId],
        )
      ).rows[0];
      expect(ep.consecutive_failures).toBe(i + 1);
      expect(ep.disabled_at === null).toBe(i < 2);
    }
    const res = await sendMessage(
      env.app,
      fx.org.cookie,
      fx.appId,
      'order.created' + (eventTypeCounter - 1),
    );
    expect(res.status).toBe(201);
    expect(res.body.deliveries).toBe(0);

    const reenabled = await call(env.app, {
      method: 'PATCH',
      url: `/v1/apps/${fx.appId}/endpoints/${fx.endpointId}`,
      cookie: fx.org.cookie,
      body: { disabled: false },
    });
    expect(reenabled.body.disabled_at).toBeNull();
    const ep = (
      await env.pool.query(
        'SELECT consecutive_failures, first_failure_at FROM endpoints WHERE id = $1',
        [fx.endpointId],
      )
    ).rows[0];
    expect(ep).toEqual({ consecutive_failures: 0, first_failure_at: null });
  });

  it('a success resets the failure streak, and a streak older than 24 h starts over', async () => {
    let status = 500;
    receiver = await startReceiver((_hit, res) => {
      res.statusCode = status;
      res.end();
    });
    const fx = await fixture(receiver.url);
    const publisher = new CapturingPublisher();
    const failOnce = async (): Promise<void> => {
      const id = await deliveryOf(await fx.send());
      await env.pool.query('UPDATE deliveries SET attempt_count = 6 WHERE id = $1', [id]);
      await processDelivery(deps(publisher), id);
    };
    const failures = async (): Promise<number> =>
      count('SELECT consecutive_failures::text AS n FROM endpoints WHERE id = $1', [fx.endpointId]);

    await failOnce();
    await failOnce();
    expect(await failures()).toBe(2);
    status = 200;
    await processDelivery(deps(publisher), await deliveryOf(await fx.send()));
    expect(await failures()).toBe(0);

    status = 500;
    await failOnce();
    await failOnce();
    await env.pool.query(
      "UPDATE endpoints SET first_failure_at = now() - interval '25 hours' WHERE id = $1",
      [fx.endpointId],
    );
    await failOnce();
    expect(await failures()).toBe(1); // the old streak expired, so this failure starts a new one
    const ep = (
      await env.pool.query('SELECT disabled_at FROM endpoints WHERE id = $1', [fx.endpointId])
    ).rows[0];
    expect(ep.disabled_at).toBeNull();
  });

  it('fails a delivery to a disabled endpoint without calling it', async () => {
    receiver = await startReceiver(respond(200));
    const fx = await fixture(receiver.url);
    const deliveryId = await deliveryOf(await fx.send());
    await call(env.app, {
      method: 'PATCH',
      url: `/v1/apps/${fx.appId}/endpoints/${fx.endpointId}`,
      cookie: fx.org.cookie,
      body: { disabled: true },
    });
    expect(await processDelivery(deps(new CapturingPublisher()), deliveryId)).toEqual({
      kind: 'endpoint-disabled',
    });
    expect(receiver.hits).toHaveLength(0);
    expect((await deliveryRow(deliveryId)).status).toBe('failed');
  });
});

describe('manual retry and attempt log', () => {
  let receiver: Receiver;
  let status = 500;
  let fx: Awaited<ReturnType<typeof fixture>>;
  let messageId: string;
  let deliveryId: string;

  beforeAll(async () => {
    receiver = await startReceiver((_hit, res) => {
      res.statusCode = status;
      res.end(`status ${status}`);
    });
    fx = await fixture(receiver.url, 'Retry Org');
    messageId = await fx.send();
    deliveryId = await deliveryOf(messageId);
  });
  afterAll(() => receiver.close());

  it('refuses to retry a delivery that is not failed (409) or belongs to another org (404)', async () => {
    const pending = await call(env.app, {
      method: 'POST',
      url: `/v1/deliveries/${deliveryId}/retry`,
      cookie: fx.org.cookie,
    });
    expect(pending.status).toBe(409);
    const stranger = await signup(env.app, 'Stranger');
    const other = await call(env.app, {
      method: 'POST',
      url: `/v1/deliveries/${deliveryId}/retry`,
      cookie: stranger.cookie,
    });
    expect(other.status).toBe(404);
  });

  it('retries a failed delivery: back to pending with a fresh budget, queued through the outbox, then delivered', async () => {
    const publisher = new CapturingPublisher();
    for (let i = 0; i < 7; i++) await processDelivery(deps(publisher), deliveryId);
    expect((await deliveryRow(deliveryId)).status).toBe('failed');

    const viewer = await addMemberWithRole(env.app, fx.org, 'viewer');
    expect(
      (
        await call(env.app, {
          method: 'POST',
          url: `/v1/deliveries/${deliveryId}/retry`,
          cookie: viewer.cookie,
        })
      ).status,
    ).toBe(403);

    await env.pool.query('UPDATE outbox SET published_at = now() WHERE published_at IS NULL');
    const res = await call(env.app, {
      method: 'POST',
      url: `/v1/deliveries/${deliveryId}/retry`,
      cookie: fx.org.cookie,
    });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ id: deliveryId, status: 'pending', attempt_count: 0 });
    expect(
      await count(
        'SELECT count(*)::text AS n FROM outbox WHERE delivery_id = $1 AND published_at IS NULL',
        [deliveryId],
      ),
    ).toBe(1);

    // Two clicks in a row: the second finds a pending delivery.
    expect(
      (
        await call(env.app, {
          method: 'POST',
          url: `/v1/deliveries/${deliveryId}/retry`,
          cookie: fx.org.cookie,
        })
      ).status,
    ).toBe(409);

    // The relay picks the outbox row up and the delivery succeeds once the receiver recovers.
    const recorder = new RecordingPublisher();
    expect(await relayOnce(env.pool, recorder)).toBe(1);
    expect(recorder.published).toEqual([deliveryId]);
    status = 200;
    expect((await processDelivery(deps(publisher), deliveryId)).kind).toBe('succeeded');
    expect(await deliveryRow(deliveryId)).toEqual({ status: 'succeeded', attempt_count: 1 });
    const audit = await call(env.app, { url: '/v1/audit-log?limit=5', cookie: fx.org.cookie });
    expect(audit.body.data.some((e: { action: string }) => e.action === 'delivery.retried')).toBe(
      true,
    );
  });

  it('lists every attempt of the message, oldest first, with cursor pagination', async () => {
    const all = await call(env.app, {
      url: `/v1/messages/${messageId}/attempts?limit=100`,
      cookie: fx.org.cookie,
    });
    expect(all.status).toBe(200);
    expect(all.body.data).toHaveLength(8); // 7 failures, then the success after the manual retry
    expect(
      all.body.data
        .slice(0, 7)
        .every((a: { response_status: number }) => a.response_status === 500),
    ).toBe(true);
    expect(all.body.data[7]).toMatchObject({
      response_status: 200,
      response_body: 'status 200',
      error: null,
    });
    expect(all.body.data[0]).toMatchObject({ delivery_id: deliveryId, endpoint_id: fx.endpointId });

    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<typeof call>> = await call(env.app, {
        url: `/v1/messages/${messageId}/attempts?limit=3${cursor ? `&cursor=${cursor}` : ''}`,
        cookie: fx.org.cookie,
      });
      seen.push(...page.body.data.map((a: { id: string }) => a.id));
      cursor = page.body.next_cursor;
    } while (cursor);
    expect(seen).toEqual(all.body.data.map((a: { id: string }) => a.id));

    const stranger = await signup(env.app, 'Stranger 2');
    expect(
      (await call(env.app, { url: `/v1/messages/${messageId}/attempts`, cookie: stranger.cookie }))
        .status,
    ).toBe(404);
  });

  it('will not retry while the endpoint is disabled', async () => {
    receiver.hits.length = 0;
    const second = await fixture(receiver.url, 'Disabled Retry Org');
    status = 500;
    const id = await deliveryOf(await second.send());
    await env.pool.query("UPDATE deliveries SET status = 'failed' WHERE id = $1", [id]);
    await call(env.app, {
      method: 'PATCH',
      url: `/v1/apps/${second.appId}/endpoints/${second.endpointId}`,
      cookie: second.org.cookie,
      body: { disabled: true },
    });
    const res = await call(env.app, {
      method: 'POST',
      url: `/v1/deliveries/${id}/retry`,
      cookie: second.org.cookie,
    });
    expect(res.status).toBe(409);
  });
});

// ---- real worker processes against the real broker ---------------------------------------------------------

const workerMain = join(__dirname, '..', 'apps', 'worker', 'dist', 'main.js');
const canRunWorker = hasBroker && existsSync(workerMain);

class WorkerProcess {
  private readonly child: ChildProcess;
  readonly output: string[] = [];

  constructor() {
    this.child = spawn(process.execPath, [workerMain], {
      env: {
        ...process.env,
        DATABASE_URL: databaseUrl,
        RABBITMQ_URL: rabbitUrl,
        ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
        LOG_LEVEL: 'info',
        DELIVERY_TIMEOUT_MS: '20000',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child.stdout?.on('data', (d: Buffer) => this.output.push(d.toString()));
    this.child.stderr?.on('data', (d: Buffer) => this.output.push(d.toString()));
  }

  ready(): Promise<void> {
    return waitFor(() => this.output.join('').includes('worker ready'), 20_000).then(
      () => undefined,
    );
  }

  /** SIGKILL: no shutdown handlers run, exactly like a crash or an OOM kill. */
  kill(): Promise<void> {
    if (this.child.exitCode !== null || this.child.signalCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      this.child.once('exit', () => resolve());
      this.child.kill('SIGKILL');
    });
  }
}

describe.skipIf(!canRunWorker)('worker process against the real broker', () => {
  const workers: WorkerProcess[] = [];
  let receiver: Receiver | undefined;

  const start = async (): Promise<WorkerProcess> => {
    const w = new WorkerProcess();
    workers.push(w);
    await w.ready();
    return w;
  };

  beforeAll(async () => {
    await env.pool.query('TRUNCATE messages CASCADE'); // nothing from earlier tests may be picked up by a real worker
    await purgeAllQueues();
  });
  afterEach(async () => {
    await Promise.all(workers.splice(0).map((w) => w.kill()));
    await receiver?.close();
    receiver = undefined;
    await purgeAllQueues();
    await env.pool.query('TRUNCATE messages CASCADE');
  });

  it('delivers an accepted message end to end, with a verifiable signature', async () => {
    receiver = await startReceiver(respond(200));
    const fx = await fixture(receiver.url, 'E2E Org');
    const worker = await start();
    const messageId = await fx.send();
    const deliveryId = await deliveryOf(messageId);
    await waitFor(async () => (await deliveryRow(deliveryId)).status === 'succeeded');
    const hit = receiver.hits[0];
    if (!hit) throw new Error('no request received');
    expect(() => verify(fx.secret, hit.headers, hit.body)).not.toThrow();
    const attemptLog = await waitFor(() =>
      worker.output
        .join('')
        .split('\n')
        .slice(0, -1)
        .find((line) => line.includes('delivery attempt recorded') && line.includes(deliveryId)),
    );
    expect(JSON.parse(attemptLog)).toMatchObject({
      messageId,
      deliveryId,
      attempt: 1,
      responseStatus: 200,
      success: true,
      durationMs: expect.any(Number),
    });
    expect(attemptLog).not.toContain(fx.secret);
    expect(attemptLog).not.toContain(receiver.url);
    expect(
      await count('SELECT count(*)::text AS n FROM attempts WHERE delivery_id = $1', [deliveryId]),
    ).toBe(1);
  });

  it('worker killed in the middle of a delivery: the message is redelivered and nothing is lost', async () => {
    let requests = 0;
    receiver = await startReceiver((_hit, res) => {
      requests++;
      if (requests === 1) return; // the first worker waits here for an answer that never comes
      res.statusCode = 200;
      res.end('ok');
    });
    const fx = await fixture(receiver.url, 'Crash Org');
    const first = await start();
    const messageId = await fx.send();
    const deliveryId = await deliveryOf(messageId);

    await waitFor(() => receiver?.hits.length === 1);
    expect((await deliveryRow(deliveryId)).status).toBe('pending'); // mid-flight: no attempt recorded yet
    expect(
      await count('SELECT count(*)::text AS n FROM attempts WHERE delivery_id = $1', [deliveryId]),
    ).toBe(0);
    await first.kill();

    await start();
    await waitFor(async () => (await deliveryRow(deliveryId)).status === 'succeeded', 30_000);
    expect(receiver.hits.length).toBeGreaterThanOrEqual(2);
    // Both requests carry the same webhook-id, which is what lets the receiver drop the duplicate.
    expect(new Set(receiver.hits.map((h) => h.headers['webhook-id']))).toEqual(
      new Set([messageId]),
    );
    expect(
      await count('SELECT count(*)::text AS n FROM attempts WHERE delivery_id = $1', [deliveryId]),
    ).toBe(1);
  });

  it('receiver fails once: the retry goes through the 5 s TTL queue and comes back by itself', async () => {
    let requests = 0;
    receiver = await startReceiver((_hit, res) => {
      requests++;
      res.statusCode = requests === 1 ? 500 : 200;
      res.end(requests === 1 ? 'try later' : 'ok');
    });
    const fx = await fixture(receiver.url, 'Retry E2E Org');
    await start();
    const started = Date.now();
    const deliveryId = await deliveryOf(await fx.send());
    await waitFor(async () => (await deliveryRow(deliveryId)).status === 'succeeded', 30_000);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(3500); // jittered 5 s: between 4 s and 5 s, minus scheduling slack
    expect(elapsed).toBeLessThan(25_000);
    expect(await deliveryRow(deliveryId)).toEqual({ status: 'succeeded', attempt_count: 2 });
    const attempts = (
      await env.pool.query(
        'SELECT response_status FROM attempts WHERE delivery_id = $1 ORDER BY id',
        [deliveryId],
      )
    ).rows;
    expect(attempts.map((a: { response_status: number }) => a.response_status)).toEqual([500, 200]);
  });
});
