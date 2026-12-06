import { randomUUID } from 'node:crypto';
import { decryptSecret, relayOnce, AmqpPublisher } from '@hookflow/core';
import { createHookFlowClient } from '@hookflow/sdk';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  RecordingPublisher,
  TcpProxy,
  amqpTarget,
  amqpUrlVia,
  drainQueue,
  hasBroker,
  purgeAllQueues,
} from './broker.js';
import {
  addMemberWithRole,
  call,
  createApiKey,
  createApplication,
  createEndpointFor,
  registerEventType,
  sendMessage,
  signup,
  startApi,
  type Account,
  type TestEnv,
} from './helpers.js';

let env: TestEnv;
beforeAll(async () => {
  env = await startApi();
});
afterAll(() => env.close());

const count = async (sql: string, params: unknown[] = []): Promise<number> =>
  Number((await env.pool.query<{ n: string }>(sql, params)).rows[0]?.n);

describe('applications, endpoints and event types', () => {
  let org: Account;
  beforeAll(async () => {
    org = await signup(env.app, 'Catalog Org');
  });

  it('creates an application, finds it by id and by uid, and allows the same uid in another org', async () => {
    const created = await createApplication(env.app, org.cookie, 'Acme', 'acme');
    expect(
      (await call(env.app, { url: `/v1/apps/${created.id}`, cookie: org.cookie })).body.uid,
    ).toBe('acme');
    expect((await call(env.app, { url: '/v1/apps/acme', cookie: org.cookie })).body.id).toBe(
      created.id,
    );

    const dup = await call(env.app, {
      method: 'POST',
      url: '/v1/apps',
      cookie: org.cookie,
      body: { name: 'x', uid: 'acme' },
    });
    expect(dup.status).toBe(409);

    const other = await signup(env.app, 'Other Org');
    await expect(
      createApplication(env.app, other.cookie, 'Acme too', 'acme'),
    ).resolves.toMatchObject({ uid: 'acme' });
  });

  it('stores the endpoint secret encrypted (AES-256-GCM) and shows it only once', async () => {
    const application = await createApplication(env.app, org.cookie);
    const ep = await createEndpointFor(env.app, org.cookie, application.id);
    expect(ep.secret).toMatch(/^whsec_/);

    const { rows } = await env.pool.query<{ secret: Buffer }>(
      'SELECT secret FROM endpoints WHERE id = $1',
      [ep.id],
    );
    const stored = rows[0]?.secret as Buffer;
    const raw = Buffer.from(ep.secret.slice('whsec_'.length), 'base64');
    expect(stored.includes(raw)).toBe(false);
    expect(stored.length).toBe(12 + 16 + 32);
    expect(decryptSecret(env.encryptionKey, stored).equals(raw)).toBe(true);

    const got = await call(env.app, {
      url: `/v1/apps/${application.id}/endpoints/${ep.id}`,
      cookie: org.cookie,
    });
    expect(JSON.stringify(got.body)).not.toContain('whsec_');

    const rotated = await call(env.app, {
      method: 'POST',
      url: `/v1/apps/${application.id}/endpoints/${ep.id}/rotate-secret`,
      cookie: org.cookie,
    });
    expect(rotated.status).toBe(200);
    expect(rotated.body.secret).not.toBe(ep.secret);
    const after = await env.pool.query<{ secret: Buffer }>(
      'SELECT secret FROM endpoints WHERE id = $1',
      [ep.id],
    );
    expect(
      decryptSecret(env.encryptionKey, after.rows[0]?.secret as Buffer).toString('base64'),
    ).toBe(rotated.body.secret.slice('whsec_'.length));
  });

  it('validates endpoint input and updates, disables and deletes endpoints', async () => {
    const application = await createApplication(env.app, org.cookie);
    const bad = await call(env.app, {
      method: 'POST',
      url: `/v1/apps/${application.id}/endpoints`,
      cookie: org.cookie,
      body: { url: 'ftp://example.com' },
    });
    expect(bad.status).toBe(400);

    const ep = await createEndpointFor(env.app, org.cookie, application.id);
    const base = `/v1/apps/${application.id}/endpoints/${ep.id}`;
    const patched = await call(env.app, {
      method: 'PATCH',
      url: base,
      cookie: org.cookie,
      body: { event_filter: ['a.b'], disabled: true },
    });
    expect(patched.body.event_filter).toEqual(['a.b']);
    expect(patched.body.disabled_at).not.toBeNull();
    const enabled = await call(env.app, {
      method: 'PATCH',
      url: base,
      cookie: org.cookie,
      body: { disabled: false },
    });
    expect(enabled.body.disabled_at).toBeNull();
    expect((await call(env.app, { method: 'DELETE', url: base, cookie: org.cookie })).status).toBe(
      204,
    );
    expect((await call(env.app, { url: base, cookie: org.cookie })).status).toBe(404);
  });

  it('rejects an invalid JSON Schema and a duplicate event type', async () => {
    const invalid = await call(env.app, {
      method: 'POST',
      url: '/v1/event-types',
      cookie: org.cookie,
      body: { name: 'bad.schema', schema: { type: 'not-a-type' } },
    });
    expect(invalid.status).toBe(422);
    await registerEventType(env.app, org.cookie, 'dup.type');
    const dup = await call(env.app, {
      method: 'POST',
      url: '/v1/event-types',
      cookie: org.cookie,
      body: { name: 'dup.type' },
    });
    expect(dup.status).toBe(409);
  });
});

describe("tenant isolation: another organization's resource is a 404", () => {
  let a: Account;
  let b: Account;
  let appA: { id: string; uid: string };
  let endpointA: { id: string };
  let messageA: string;

  beforeAll(async () => {
    a = await signup(env.app, 'Tenant A');
    b = await signup(env.app, 'Tenant B');
    appA = await createApplication(env.app, a.cookie, 'A app', 'shared-uid');
    endpointA = await createEndpointFor(env.app, a.cookie, appA.id);
    await registerEventType(env.app, a.cookie, 'thing.happened');
    messageA = (await sendMessage(env.app, a.cookie, appA.id, 'thing.happened')).body.id;
  });

  it.each([
    ['GET', (x: { id: string }) => `/v1/apps/${x.id}`],
    ['PATCH', (x: { id: string }) => `/v1/apps/${x.id}`],
    ['DELETE', (x: { id: string }) => `/v1/apps/${x.id}`],
    ['GET', (x: { id: string }) => `/v1/apps/${x.id}/endpoints`],
    ['POST', (x: { id: string }) => `/v1/apps/${x.id}/endpoints`],
    ['GET', (x: { id: string }) => `/v1/apps/${x.id}/messages`],
    ['POST', (x: { id: string }) => `/v1/apps/${x.id}/messages`],
  ] as const)("%s on the other org's application is 404 (also by uid)", async (method, url) => {
    const body =
      method === 'GET' || method === 'DELETE'
        ? undefined
        : method === 'PATCH'
          ? { name: 'hijack' }
          : { url: 'https://example.com', event_type: 'thing.happened', payload: {} };
    for (const ref of [appA, { id: appA.uid }]) {
      const res = await call(env.app, { method, url: url(ref), cookie: b.cookie, body });
      expect(res.status, `${method} ${url(ref)}`).toBe(404);
    }
  });

  it('hides endpoints, messages and message details of another org', async () => {
    const own = await createApplication(env.app, b.cookie, 'B app');
    const base = `/v1/apps/${appA.id}/endpoints/${endpointA.id}`;
    expect((await call(env.app, { url: base, cookie: b.cookie })).status).toBe(404);
    expect(
      (
        await call(env.app, {
          method: 'PATCH',
          url: base,
          cookie: b.cookie,
          body: { disabled: true },
        })
      ).status,
    ).toBe(404);
    expect(
      (await call(env.app, { method: 'POST', url: `${base}/rotate-secret`, cookie: b.cookie }))
        .status,
    ).toBe(404);
    // Using B's own app id with A's endpoint id must not work either.
    expect(
      (
        await call(env.app, {
          url: `/v1/apps/${own.id}/endpoints/${endpointA.id}`,
          cookie: b.cookie,
        })
      ).status,
    ).toBe(404);
    expect(
      (await call(env.app, { url: `/v1/messages/${messageA}`, cookie: b.cookie })).status,
    ).toBe(404);
    expect(
      (await call(env.app, { url: `/v1/messages/${messageA}`, cookie: a.cookie })).status,
    ).toBe(200);

    const disabled = await env.pool.query('SELECT disabled_at FROM endpoints WHERE id = $1', [
      endpointA.id,
    ]);
    expect(disabled.rows[0].disabled_at).toBeNull();
  });

  it('keeps event types and application lists per organization', async () => {
    expect(
      (await call(env.app, { url: '/v1/apps', cookie: b.cookie })).body.data.map(
        (x: { uid: string }) => x.uid,
      ),
    ).not.toContain('shared-uid');
    expect((await call(env.app, { url: '/v1/event-types', cookie: b.cookie })).body.data).toEqual(
      [],
    );
    const sent = await sendMessage(
      env.app,
      b.cookie,
      (await createApplication(env.app, b.cookie, 'B2')).id,
      'thing.happened',
    );
    expect(sent.status).toBe(422); // B never registered A's event type
  });

  it('every tenant-scoped repository function takes orgId right after the db handle', async () => {
    const { readdirSync, readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const dir = join(__dirname, '..', 'apps', 'api', 'src', 'repos');
    const files = readdirSync(dir).filter((f) => f.endsWith('.ts') && f !== 'accounts.ts');
    expect(files).toEqual(
      expect.arrayContaining(['apps.ts', 'endpoints.ts', 'eventTypes.ts', 'messages.ts']),
    );
    for (const file of files) {
      const source = readFileSync(join(dir, file), 'utf8');
      const total = [...source.matchAll(/export async function /g)].length;
      const ok = [...source.matchAll(/export async function \w+\(\s*db: Db,\s*orgId: string/g)]
        .length;
      expect(ok, file).toBe(total);
    }
  });
});

describe('role matrix for resources', () => {
  let owner: Account;
  let admin: { cookie: string };
  let viewer: { cookie: string };
  let appRef: string;

  beforeAll(async () => {
    owner = await signup(env.app, 'Roles Org');
    admin = await addMemberWithRole(env.app, owner, 'admin');
    viewer = await addMemberWithRole(env.app, owner, 'viewer');
    appRef = (await createApplication(env.app, owner.cookie, 'App', 'roles-app')).id;
    await registerEventType(env.app, owner.cookie, 'role.test');
  });

  const rows = [
    {
      name: 'POST /v1/apps',
      method: 'POST',
      url: () => '/v1/apps',
      body: () => ({ name: 'N' }),
      expected: [201, 201, 403],
    },
    {
      name: 'GET /v1/apps',
      method: 'GET',
      url: () => '/v1/apps',
      body: () => undefined,
      expected: [200, 200, 200],
    },
    {
      name: 'POST endpoint',
      method: 'POST',
      url: () => `/v1/apps/${appRef}/endpoints`,
      body: () => ({ url: 'https://example.com/x' }),
      expected: [201, 201, 403],
    },
    {
      name: 'POST event type',
      method: 'POST',
      url: () => '/v1/event-types',
      body: () => ({ name: `t${randomUUID().slice(0, 8)}` }),
      expected: [201, 201, 403],
    },
    {
      name: 'POST message',
      method: 'POST',
      url: () => `/v1/apps/${appRef}/messages`,
      body: () => ({ event_type: 'role.test', payload: {} }),
      expected: [201, 201, 403],
    },
    {
      name: 'GET messages',
      method: 'GET',
      url: () => `/v1/apps/${appRef}/messages`,
      body: () => undefined,
      expected: [200, 200, 200],
    },
    {
      name: 'DELETE app',
      method: 'DELETE',
      url: () => `/v1/apps/${randomUUID()}`,
      body: () => undefined,
      expected: [404, 404, 403],
    },
  ] as const;

  for (const row of rows) {
    ['owner', 'admin', 'viewer'].forEach((role, i) => {
      it(`${role.padEnd(6)} ${row.name} -> ${row.expected[i]}`, async () => {
        const who = { owner, admin, viewer }[role as 'owner'];
        const res = await call(env.app, {
          method: row.method,
          url: row.url(),
          cookie: who.cookie,
          body: row.body(),
        });
        expect(res.status).toBe(row.expected[i]);
      });
    });
  }

  it('sends and replays one event through the SDK over HTTP', async () => {
    const key = await createApiKey(env.app, owner.cookie);
    const apiUrl = await env.app.listen({ host: '127.0.0.1', port: 0 });
    const sender = createHookFlowClient({ apiUrl, apiKey: key.key });
    const input = {
      application: appRef,
      eventType: 'role.test',
      payload: { via: 'sdk' },
      idempotencyKey: randomUUID(),
    };
    const first = await sender.sendEvent(input);
    const replay = await sender.sendEvent(input);
    expect(first).toMatchObject({ replayed: false, messageId: expect.any(String) });
    expect(replay).toMatchObject({
      messageId: first.messageId,
      deliveries: first.deliveries,
      replayed: true,
    });
    expect(first.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(replay.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(replay.requestId).not.toBe(first.requestId);
  });
});

describe('POST /v1/apps/:app/messages', () => {
  let org: Account;
  let application: { id: string };

  beforeAll(async () => {
    org = await signup(env.app, 'Messages Org');
    application = await createApplication(env.app, org.cookie, 'App', 'msg-app');
    await registerEventType(env.app, org.cookie, 'invoice.paid', {
      type: 'object',
      required: ['amount'],
      properties: { amount: { type: 'integer', minimum: 1 } },
      additionalProperties: false,
    });
    await registerEventType(env.app, org.cookie, 'user.created');
  });

  it('validates the payload against the event type schema and rejects unknown event types', async () => {
    const bad = await sendMessage(env.app, org.cookie, application.id, 'invoice.paid', {
      amount: 'ten',
    });
    expect(bad.status).toBe(422);
    expect(bad.body.type).toBe('urn:hookflow:problem:payload-schema-mismatch');
    expect(bad.body.errors.length).toBeGreaterThan(0);
    const unknown = await sendMessage(env.app, org.cookie, application.id, 'nope.never');
    expect(unknown.status).toBe(422);
    expect(unknown.body.type).toBe('urn:hookflow:problem:unknown-event-type');
    expect(
      (await sendMessage(env.app, org.cookie, application.id, 'invoice.paid', { amount: 5 }))
        .status,
    ).toBe(201);
  });

  it('rejects a payload over 256 KiB with 413', async () => {
    const res = await sendMessage(env.app, org.cookie, application.id, 'user.created', {
      blob: 'x'.repeat(300 * 1024),
    });
    expect(res.status).toBe(413);
    expect(res.headers['content-type']).toMatch(/problem\+json/);
  });

  it('creates one delivery and one outbox row per subscribed, enabled endpoint', async () => {
    const app2 = await createApplication(env.app, org.cookie, 'Fan-out');
    const all = await createEndpointFor(env.app, org.cookie, app2.id, 'https://example.com/all');
    const onlyInvoices = await createEndpointFor(
      env.app,
      org.cookie,
      app2.id,
      'https://example.com/inv',
      ['invoice.paid'],
    );
    const onlyUsers = await createEndpointFor(
      env.app,
      org.cookie,
      app2.id,
      'https://example.com/usr',
      ['user.created'],
    );
    const off = await createEndpointFor(env.app, org.cookie, app2.id, 'https://example.com/off');
    await call(env.app, {
      method: 'PATCH',
      url: `/v1/apps/${app2.id}/endpoints/${off.id}`,
      cookie: org.cookie,
      body: { disabled: true },
    });

    const res = await sendMessage(env.app, org.cookie, app2.id, 'invoice.paid', { amount: 3 });
    expect(res.status).toBe(201);
    expect(res.body.deliveries).toBe(2);
    const targets = (
      await env.pool.query<{ endpoint_id: string }>(
        'SELECT endpoint_id FROM deliveries WHERE message_id = $1',
        [res.body.id],
      )
    ).rows.map((r) => r.endpoint_id);
    expect(targets.sort()).toEqual([all.id, onlyInvoices.id].sort());
    expect(targets).not.toContain(onlyUsers.id);
    expect(
      await count(
        'SELECT count(*)::text AS n FROM outbox WHERE message_id = $1 AND published_at IS NULL',
        [res.body.id],
      ),
    ).toBe(2);
  });

  it('treats a repeated Idempotency-Key as the same message: one row, one set of deliveries', async () => {
    const app3 = await createApplication(env.app, org.cookie, 'Idem');
    await createEndpointFor(env.app, org.cookie, app3.id);
    const key = `key-${randomUUID()}`;
    const first = await sendMessage(env.app, org.cookie, app3.id, 'user.created', { n: 1 }, key);
    const second = await sendMessage(env.app, org.cookie, app3.id, 'user.created', { n: 1 }, key);
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.body.id).toBe(first.body.id);
    expect(second.body.deliveries).toBe(1);
    expect(
      await count('SELECT count(*)::text AS n FROM messages WHERE app_id = $1', [app3.id]),
    ).toBe(1);
    expect(
      await count(
        'SELECT count(*)::text AS n FROM outbox o JOIN messages m ON m.id = o.message_id WHERE m.app_id = $1',
        [app3.id],
      ),
    ).toBe(1);

    const differing = await sendMessage(
      env.app,
      org.cookie,
      app3.id,
      'user.created',
      { n: 2 },
      key,
    );
    expect(differing.status).toBe(422);
    expect(differing.body.type).toBe('urn:hookflow:problem:idempotency-key-reuse');
  });

  it('keeps the same key independent between applications and unlimited without a key', async () => {
    const x = await createApplication(env.app, org.cookie, 'X');
    const y = await createApplication(env.app, org.cookie, 'Y');
    const a = await sendMessage(env.app, org.cookie, x.id, 'user.created', {}, 'shared');
    const b = await sendMessage(env.app, org.cookie, y.id, 'user.created', {}, 'shared');
    expect([a.status, b.status]).toEqual([201, 201]);
    const n1 = await sendMessage(env.app, org.cookie, x.id, 'user.created', {});
    const n2 = await sendMessage(env.app, org.cookie, x.id, 'user.created', {});
    expect([n1.status, n2.status]).toEqual([201, 201]);
  });

  it('creates exactly one message when 20 requests with the same key race', async () => {
    const app4 = await createApplication(env.app, org.cookie, 'Race');
    await createEndpointFor(env.app, org.cookie, app4.id);
    const key = `race-${randomUUID()}`;
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        sendMessage(env.app, org.cookie, app4.id, 'user.created', { race: true }, key),
      ),
    );
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 200)).toHaveLength(19);
    expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
    expect(
      await count('SELECT count(*)::text AS n FROM messages WHERE app_id = $1', [app4.id]),
    ).toBe(1);
    expect(
      await count(
        'SELECT count(*)::text AS n FROM outbox o JOIN messages m ON m.id = o.message_id WHERE m.app_id = $1',
        [app4.id],
      ),
    ).toBe(1);
  });

  it('writes the message and its outbox rows in one transaction: a failing outbox insert leaves no message', async () => {
    const app5 = await createApplication(env.app, org.cookie, 'Atomic');
    await createEndpointFor(env.app, org.cookie, app5.id);
    await env.pool.query(`
      CREATE OR REPLACE FUNCTION hf_test_fail_outbox() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'simulated outbox failure'; END $$`);
    await env.pool.query(
      'CREATE TRIGGER hf_test_fail BEFORE INSERT ON outbox FOR EACH ROW EXECUTE FUNCTION hf_test_fail_outbox()',
    );
    try {
      const res = await sendMessage(
        env.app,
        org.cookie,
        app5.id,
        'user.created',
        { doomed: true },
        'doomed',
      );
      expect(res.status).toBe(500);
    } finally {
      await env.pool.query('DROP TRIGGER hf_test_fail ON outbox');
      await env.pool.query('DROP FUNCTION hf_test_fail_outbox()');
    }
    expect(
      await count('SELECT count(*)::text AS n FROM messages WHERE app_id = $1', [app5.id]),
    ).toBe(0);
    expect(
      await count(
        'SELECT count(*)::text AS n FROM deliveries d JOIN endpoints e ON e.id = d.endpoint_id WHERE e.app_id = $1',
        [app5.id],
      ),
    ).toBe(0);
    // The same key works afterwards: nothing was left behind by the failed attempt.
    expect(
      (await sendMessage(env.app, org.cookie, app5.id, 'user.created', { doomed: false }, 'doomed'))
        .status,
    ).toBe(201);
  });

  it('lists messages newest first with cursor pagination and filters by status and event type', async () => {
    const app6 = await createApplication(env.app, org.cookie, 'Paging');
    await createEndpointFor(env.app, org.cookie, app6.id);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++)
      ids.push((await sendMessage(env.app, org.cookie, app6.id, 'user.created', { i })).body.id);
    await sendMessage(env.app, org.cookie, app6.id, 'invoice.paid', { amount: 1 });

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res: Awaited<ReturnType<typeof call>> = await call(env.app, {
        url: `/v1/apps/${app6.id}/messages?limit=2&event_type=user.created${cursor ? `&cursor=${cursor}` : ''}`,
        cookie: org.cookie,
      });
      expect(res.status).toBe(200);
      seen.push(...res.body.data.map((m: { id: string }) => m.id));
      cursor = res.body.next_cursor;
      pages++;
    } while (cursor);
    expect(pages).toBe(3);
    expect(seen).toEqual([...ids].reverse());

    const pending = await call(env.app, {
      url: `/v1/apps/${app6.id}/messages?status=pending&limit=100`,
      cookie: org.cookie,
    });
    expect(pending.body.data).toHaveLength(6);
    const failed = await call(env.app, {
      url: `/v1/apps/${app6.id}/messages?status=failed`,
      cookie: org.cookie,
    });
    expect(failed.body.data).toHaveLength(0);
  });
});

describe('outbox relay', () => {
  async function seedUnpublished(n: number): Promise<string[]> {
    await env.pool.query('TRUNCATE outbox CASCADE');
    const owner = await signup(env.app, 'Relay Org');
    const application = await createApplication(env.app, owner.cookie);
    await createEndpointFor(env.app, owner.cookie, application.id);
    await registerEventType(env.app, owner.cookie, 'relay.test');
    const responses = await Promise.all(
      Array.from({ length: n }, (_, i) =>
        sendMessage(env.app, owner.cookie, application.id, 'relay.test', { i }),
      ),
    );
    expect(responses.every((r) => r.status === 201)).toBe(true);
    const { rows } = await env.pool.query<{ delivery_id: string }>(
      'SELECT delivery_id FROM outbox ORDER BY id',
    );
    return rows.map((r) => r.delivery_id);
  }

  it('runs 50 relays concurrently and publishes each outbox row exactly once', async () => {
    if (hasBroker) await purgeAllQueues();
    const expected = await seedUnpublished(100);
    const inner = hasBroker ? new AmqpPublisher(process.env.RABBITMQ_URL as string) : undefined;
    const recorder = new RecordingPublisher(inner);

    const perRelay = await Promise.all(
      Array.from({ length: 50 }, async () => {
        let total = 0;
        for (;;) {
          const n = await relayOnce(env.pool, recorder, 5);
          if (n === 0) return total;
          total += n;
        }
      }),
    );
    await recorder.close();

    expect(perRelay.reduce((a, b) => a + b, 0)).toBe(100);
    expect(recorder.published).toHaveLength(100);
    expect(new Set(recorder.published).size).toBe(100);
    expect([...recorder.published].sort()).toEqual([...expected].sort());
    expect(await count('SELECT count(*)::text AS n FROM outbox WHERE published_at IS NULL')).toBe(
      0,
    );

    if (hasBroker) {
      // The broker agrees: exactly one queued message per delivery, no duplicates.
      const queued = (await drainQueue()).map(
        (b) => (JSON.parse(b) as { deliveryId: string }).deliveryId,
      );
      expect(queued).toHaveLength(100);
      expect(new Set(queued).size).toBe(100);
    }
  });

  it('does not touch rows locked by another relay (SKIP LOCKED)', async () => {
    await seedUnpublished(4);
    const holder = await env.pool.connect();
    try {
      await holder.query('BEGIN');
      const locked = await holder.query<{ id: string }>(
        'SELECT id FROM outbox WHERE published_at IS NULL ORDER BY id LIMIT 3 FOR UPDATE',
      );
      expect(locked.rows).toHaveLength(3);
      const recorder = new RecordingPublisher();
      expect(await relayOnce(env.pool, recorder, 100)).toBe(1);
      expect(await relayOnce(env.pool, recorder, 100)).toBe(0);
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    expect(await relayOnce(env.pool, new RecordingPublisher(), 100)).toBe(3);
  });

  it('leaves rows unpublished when publishing fails, and publishes them on the next pass', async () => {
    await seedUnpublished(3);
    const failing = {
      publish: async (): Promise<void> => {
        throw new Error('broker unavailable');
      },
      close: async (): Promise<void> => undefined,
    };
    await expect(relayOnce(env.pool, failing, 100)).rejects.toThrow(/broker unavailable/);
    expect(await count('SELECT count(*)::text AS n FROM outbox WHERE published_at IS NULL')).toBe(
      3,
    );
    expect(await relayOnce(env.pool, new RecordingPublisher(), 100)).toBe(3);
  });

  it.skipIf(!hasBroker)(
    'broker connection lost after a confirmed publish: the next message stays in the outbox until reconnection',
    async () => {
      await purgeAllQueues();
      await env.pool.query('TRUNCATE outbox CASCADE');
      const proxy = new TcpProxy(amqpTarget());
      await proxy.start();
      const publisher = new AmqpPublisher(amqpUrlVia(proxy.port), 3000);
      try {
        const owner = await signup(env.app, 'Outage Org');
        const application = await createApplication(env.app, owner.cookie);
        await createEndpointFor(env.app, owner.cookie, application.id);
        await registerEventType(env.app, owner.cookie, 'outage.test');

        // Establish a real confirming connection before cutting the link.
        const first = await sendMessage(env.app, owner.cookie, application.id, 'outage.test', {
          phase: 'before',
        });
        expect(first.status).toBe(201);
        expect(await relayOnce(env.pool, publisher)).toBe(1);
        expect(await drainQueue()).toHaveLength(1);
        await proxy.stop();

        const accepted = await sendMessage(env.app, owner.cookie, application.id, 'outage.test', {
          phase: 'outage',
        });
        expect(accepted.status).toBe(201);
        expect(accepted.body.deliveries).toBe(1);
        await expect(relayOnce(env.pool, publisher)).rejects.toThrow();
        expect(
          await count('SELECT count(*)::text AS n FROM outbox WHERE published_at IS NULL'),
        ).toBe(1);

        await proxy.start();
        expect(await relayOnce(env.pool, publisher)).toBe(1);
        expect(
          await count('SELECT count(*)::text AS n FROM outbox WHERE published_at IS NULL'),
        ).toBe(0);
        const { rows } = await env.pool.query<{ id: string }>(
          'SELECT id FROM deliveries WHERE message_id = $1',
          [accepted.body.id],
        );
        const queued = (await drainQueue()).map(
          (b) => (JSON.parse(b) as { deliveryId: string }).deliveryId,
        );
        expect(queued).toEqual([rows[0]?.id]);
      } finally {
        await publisher.close();
        await proxy.stop();
      }
    },
  );
});
