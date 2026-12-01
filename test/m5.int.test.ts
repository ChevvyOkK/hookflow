import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  call,
  createApiKey,
  createApplication,
  createEndpointFor,
  login,
  registerEventType,
  sendMessage,
  signup,
  startApi,
  uniqueEmail,
  PASSWORD,
  sessionCookie,
  type TestEnv,
} from './helpers.js';

let env: TestEnv;
beforeAll(async () => {
  env = await startApi();
});
afterAll(() => env.close());

describe('organization switching (dashboard)', () => {
  it('lists the organizations of the user, creates another and switches between them', async () => {
    const acct = await signup(env.app, 'First');

    const first = await call(env.app, { url: '/v1/auth/orgs', cookie: acct.cookie });
    expect(first.status).toBe(200);
    expect(first.body.data).toEqual([
      { id: acct.orgId, name: 'First', role: 'owner', current: true },
    ]);

    const created = await call(env.app, {
      method: 'POST',
      url: '/v1/auth/orgs',
      cookie: acct.cookie,
      body: { name: 'Second' },
    });
    expect(created.status).toBe(201);
    const secondCookie = sessionCookie(created);
    const secondId = created.body.org.id as string;

    const me = await call(env.app, { url: '/v1/auth/me', cookie: secondCookie });
    expect(me.body.org.id).toBe(secondId);
    // The cookie of the previous session was invalidated by the switch.
    expect((await call(env.app, { url: '/v1/auth/me', cookie: acct.cookie })).status).toBe(401);

    const back = await call(env.app, {
      method: 'POST',
      url: '/v1/auth/switch-org',
      cookie: secondCookie,
      body: { orgId: acct.orgId },
    });
    expect(back.status).toBe(200);
    expect(back.body.org.id).toBe(acct.orgId);
    const backCookie = sessionCookie(back);
    const orgs = await call(env.app, { url: '/v1/auth/orgs', cookie: backCookie });
    expect(orgs.body.data.map((o: { current: boolean }) => o.current)).toEqual([true, false]);
  });

  it('answers 404 for an organization the user does not belong to, and refuses API keys', async () => {
    const mine = await signup(env.app, 'Mine');
    const theirs = await signup(env.app, 'Theirs');
    const res = await call(env.app, {
      method: 'POST',
      url: '/v1/auth/switch-org',
      cookie: mine.cookie,
      body: { orgId: theirs.orgId },
    });
    expect(res.status).toBe(404);

    const key = await createApiKey(env.app, mine.cookie);
    const viaKey = await call(env.app, { url: '/v1/auth/orgs', apiKey: key.key });
    expect(viaKey.status).toBe(403);
    expect((await call(env.app, { url: '/v1/auth/orgs' })).status).toBe(401);
  });

  it('login still works with the second organization after creating it', async () => {
    const email = uniqueEmail();
    const res = await call(env.app, {
      method: 'POST',
      url: '/v1/auth/signup',
      body: { email, password: PASSWORD, orgName: 'A' },
    });
    const cookie = sessionCookie(res);
    const created = await call(env.app, {
      method: 'POST',
      url: '/v1/auth/orgs',
      cookie,
      body: { name: 'B' },
    });
    await login(env.app, email, created.body.org.id);
  });
});

describe('message list status and stats', () => {
  it('reports the worst delivery status per message', async () => {
    const acct = await signup(env.app, 'Status org');
    const application = await createApplication(env.app, acct.cookie);
    await registerEventType(env.app, acct.cookie, 'a.b');
    await createEndpointFor(env.app, acct.cookie, application.id);
    await createEndpointFor(env.app, acct.cookie, application.id, 'https://example.org/hook');
    const sent = await sendMessage(env.app, acct.cookie, application.id, 'a.b');
    expect(sent.status).toBe(201);
    const none = await createApplication(env.app, acct.cookie, 'No endpoints');
    await sendMessage(env.app, acct.cookie, none.id, 'a.b');

    await env.pool.query("UPDATE deliveries SET status = 'succeeded' WHERE message_id = $1", [
      sent.body.id,
    ]);
    const list = async (appId: string) =>
      (await call(env.app, { url: `/v1/apps/${appId}/messages`, cookie: acct.cookie })).body.data[0]
        .delivery_status;
    expect(await list(application.id)).toBe('succeeded');

    await env.pool.query(
      "UPDATE deliveries SET status = 'pending' WHERE id = (SELECT id FROM deliveries WHERE message_id = $1 LIMIT 1)",
      [sent.body.id],
    );
    expect(await list(application.id)).toBe('pending');

    await env.pool.query(
      "UPDATE deliveries SET status = 'failed' WHERE id = (SELECT id FROM deliveries WHERE message_id = $1 LIMIT 1)",
      [sent.body.id],
    );
    expect(await list(application.id)).toBe('failed');
    expect(await list(none.id)).toBe('none');
  });

  it('aggregates attempts into hourly buckets and keeps organizations apart', async () => {
    const acct = await signup(env.app, 'Stats org');
    const other = await signup(env.app, 'Other stats org');
    const application = await createApplication(env.app, acct.cookie);
    await registerEventType(env.app, acct.cookie, 'a.b');
    await createEndpointFor(env.app, acct.cookie, application.id);
    const sent = await sendMessage(env.app, acct.cookie, application.id, 'a.b');
    const { rows } = await env.pool.query<{ id: string }>(
      'SELECT id FROM deliveries WHERE message_id = $1',
      [sent.body.id],
    );
    const deliveryId = rows[0]?.id;
    for (const [status, ms] of [
      [200, 100],
      [200, 300],
      [500, 200],
      [null, 50],
    ] as const) {
      await env.pool.query(
        'INSERT INTO attempts (delivery_id, duration_ms, response_status, error) VALUES ($1, $2, $3, $4)',
        [deliveryId, ms, status, status === null ? 'timeout' : null],
      );
    }

    const res = await call(env.app, {
      url: `/v1/apps/${application.id}/stats?hours=3`,
      cookie: acct.cookie,
    });
    expect(res.status).toBe(200);
    expect(res.body.buckets).toHaveLength(3);
    const current = res.body.buckets[2];
    expect(current).toMatchObject({ ok: 2, failed: 2, p50_ms: 150 });
    expect(res.body.buckets[0]).toMatchObject({ ok: 0, failed: 0, p50_ms: null });

    expect(
      (
        await call(env.app, {
          url: `/v1/apps/${application.id}/stats`,
          cookie: other.cookie,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call(env.app, {
          url: `/v1/apps/${application.id}/stats?hours=0`,
          cookie: acct.cookie,
        })
      ).status,
    ).toBe(400);
  });
});
