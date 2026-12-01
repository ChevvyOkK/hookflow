import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  PASSWORD,
  addMemberWithRole,
  call,
  createApiKey,
  login,
  sessionCookie,
  signup,
  startApi,
  uniqueEmail,
  type Account,
  type TestEnv,
} from './helpers.js';

let env: TestEnv;
beforeAll(async () => {
  env = await startApi();
});
afterAll(() => env.close());

describe('sessions and passwords', () => {
  it('sign-up stores an argon2id hash and sets an httpOnly session cookie', async () => {
    const email = uniqueEmail();
    const res = await call(env.app, {
      method: 'POST',
      url: '/v1/auth/signup',
      body: { email, password: PASSWORD, orgName: 'Cookie Co' },
    });
    expect(res.status).toBe(201);
    expect(res.body.role).toBe('owner');
    const setCookie = String(res.raw.headers['set-cookie']);
    expect(setCookie).toMatch(/hf_session=/);
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=Lax/i);

    const { rows } = await env.pool.query('SELECT password_hash FROM users WHERE email = $1', [
      email,
    ]);
    expect(rows[0].password_hash).toMatch(/^\$argon2id\$/);
    expect(rows[0].password_hash).not.toContain(PASSWORD);

    // The database holds only the SHA-256 of the cookie token, never the token itself.
    const token = sessionCookie(res).split('=')[1] as string;
    const sessions = await env.pool.query('SELECT token_hash FROM sessions WHERE user_id = $1', [
      res.body.user.id,
    ]);
    expect(sessions.rows[0].token_hash).toHaveLength(32);
    expect(sessions.rows[0].token_hash.toString('base64url')).not.toBe(token);
  });

  it('rejects a duplicate e-mail (case-insensitively) with a 409 problem', async () => {
    const a = await signup(env.app);
    const res = await call(env.app, {
      method: 'POST',
      url: '/v1/auth/signup',
      body: { email: a.email.toUpperCase(), password: PASSWORD, orgName: 'Dup' },
    });
    expect(res.status).toBe(409);
    expect(res.headers['content-type']).toMatch(/problem\+json/);
  });

  it('logs in, answers /me, logs out and the old cookie stops working', async () => {
    const a = await signup(env.app);
    const cookie = await login(env.app, a.email);
    const me = await call(env.app, { url: '/v1/auth/me', cookie });
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ kind: 'session', role: 'owner', user: { email: a.email } });

    const out = await call(env.app, { method: 'POST', url: '/v1/auth/logout', cookie });
    expect(out.status).toBe(204);
    expect((await call(env.app, { url: '/v1/auth/me', cookie })).status).toBe(401);
  });

  it('gives the same 401 for a wrong password and an unknown e-mail', async () => {
    const a = await signup(env.app);
    const wrong = await call(env.app, {
      method: 'POST',
      url: '/v1/auth/login',
      body: { email: a.email, password: 'x'.repeat(12) },
    });
    const unknown = await call(env.app, {
      method: 'POST',
      url: '/v1/auth/login',
      body: { email: uniqueEmail('ghost'), password: 'x'.repeat(12) },
    });
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body.detail).toBe(unknown.body.detail);
  });

  it('refuses to log into an organization the user does not belong to', async () => {
    const a = await signup(env.app);
    const b = await signup(env.app);
    const res = await call(env.app, {
      method: 'POST',
      url: '/v1/auth/login',
      body: { email: a.email, password: PASSWORD, orgId: b.orgId },
    });
    expect(res.status).toBe(403);
  });

  it('ignores expired sessions', async () => {
    const a = await signup(env.app);
    await env.pool.query(
      "UPDATE sessions SET expires_at = now() - interval '1 second' WHERE user_id = $1",
      [a.userId],
    );
    expect((await call(env.app, { url: '/v1/members', cookie: a.cookie })).status).toBe(401);
  });

  it("takes a removed member's access away immediately, even with a live session", async () => {
    const owner = await signup(env.app);
    const viewer = await addMemberWithRole(env.app, owner, 'viewer');
    expect((await call(env.app, { url: '/v1/members', cookie: viewer.cookie })).status).toBe(200);
    const del = await call(env.app, {
      method: 'DELETE',
      url: `/v1/members/${viewer.userId}`,
      cookie: owner.cookie,
    });
    expect(del.status).toBe(204);
    expect((await call(env.app, { url: '/v1/members', cookie: viewer.cookie })).status).toBe(401);
  });
});

describe('api keys', () => {
  let owner: Account;
  beforeAll(async () => {
    owner = await signup(env.app);
  });

  it('shows the key once, stores only its SHA-256, and authenticates with it', async () => {
    const created = await createApiKey(env.app, owner.cookie);
    expect(created.key).toMatch(/^hfk_[0-9a-f]{12}_[A-Za-z0-9_-]{43}$/);

    const { rows } = await env.pool.query('SELECT key_hash, prefix FROM api_keys WHERE id = $1', [
      created.id,
    ]);
    const secret = created.key.slice(created.prefix.length + 1);
    expect(rows[0].key_hash).toHaveLength(32);
    expect(rows[0].key_hash.toString('base64url')).not.toBe(secret);
    expect(rows[0].prefix).toBe(created.prefix);

    const list = await call(env.app, { url: '/v1/api-keys', cookie: owner.cookie });
    expect(JSON.stringify(list.body)).not.toContain(secret);

    const me = await call(env.app, { url: '/v1/auth/me', apiKey: created.key });
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ kind: 'api_key', role: 'admin', api_key_id: created.id });
    const used = await env.pool.query('SELECT last_used_at FROM api_keys WHERE id = $1', [
      created.id,
    ]);
    expect(used.rows[0].last_used_at).not.toBeNull();
  });

  it('rejects a wrong secret under a valid prefix, an unknown prefix and a revoked key', async () => {
    const k = await createApiKey(env.app, owner.cookie);
    const wrongSecret = `${k.prefix}_${'A'.repeat(43)}`;
    const unknown = `hfk_${'0'.repeat(12)}_${'A'.repeat(43)}`;
    expect((await call(env.app, { url: '/v1/auth/me', apiKey: wrongSecret })).status).toBe(401);
    expect((await call(env.app, { url: '/v1/auth/me', apiKey: unknown })).status).toBe(401);

    expect(
      (await call(env.app, { method: 'DELETE', url: `/v1/api-keys/${k.id}`, cookie: owner.cookie }))
        .status,
    ).toBe(204);
    expect((await call(env.app, { url: '/v1/auth/me', apiKey: k.key })).status).toBe(401);
  });

  it('cannot be used to mint keys or manage members', async () => {
    const k = await createApiKey(env.app, owner.cookie);
    expect(
      (await call(env.app, { method: 'POST', url: '/v1/api-keys', apiKey: k.key })).status,
    ).toBe(403);
    expect(
      (
        await call(env.app, {
          method: 'POST',
          url: '/v1/members',
          apiKey: k.key,
          body: { email: uniqueEmail(), role: 'viewer' },
        })
      ).status,
    ).toBe(403);
    expect((await call(env.app, { url: '/v1/members', apiKey: k.key })).status).toBe(200);
  });
});

describe("tenant isolation: another organization's resource is a 404", () => {
  let a: Account;
  let b: Account;
  let keyOfB: { id: string };
  beforeAll(async () => {
    a = await signup(env.app, 'Org A');
    b = await signup(env.app, 'Org B');
    keyOfB = await createApiKey(env.app, b.cookie);
  });

  it('cannot revoke a key of another organization', async () => {
    const res = await call(env.app, {
      method: 'DELETE',
      url: `/v1/api-keys/${keyOfB.id}`,
      cookie: a.cookie,
    });
    expect(res.status).toBe(404);
    const row = await env.pool.query('SELECT revoked_at FROM api_keys WHERE id = $1', [keyOfB.id]);
    expect(row.rows[0].revoked_at).toBeNull();
  });

  it('cannot see, change or remove members of another organization', async () => {
    expect(
      (
        await call(env.app, {
          method: 'PATCH',
          url: `/v1/members/${b.userId}`,
          cookie: a.cookie,
          body: { role: 'viewer' },
        })
      ).status,
    ).toBe(404);
    expect(
      (await call(env.app, { method: 'DELETE', url: `/v1/members/${b.userId}`, cookie: a.cookie }))
        .status,
    ).toBe(404);
    const list = await call(env.app, { url: '/v1/members', cookie: a.cookie });
    expect(list.body.data.map((m: { user_id: string }) => m.user_id)).toEqual([a.userId]);
  });

  it('lists only its own keys and audit entries', async () => {
    const keys = await call(env.app, { url: '/v1/api-keys', cookie: a.cookie });
    expect(keys.body.data).toEqual([]);
    const audit = await call(env.app, { url: '/v1/audit-log', cookie: a.cookie });
    expect(audit.body.data.every((e: { target: string }) => !e.target.includes(keyOfB.id))).toBe(
      true,
    );
  });

  it('every tenant-scoped repository function takes orgId right after the db handle', () => {
    const dir = join(__dirname, '..', 'apps', 'api', 'src', 'repos');
    const tenantFiles = readdirSync(dir).filter((f) => f.endsWith('.ts') && f !== 'accounts.ts');
    expect(tenantFiles.length).toBeGreaterThan(0);
    for (const file of tenantFiles) {
      const source = readFileSync(join(dir, file), 'utf8');
      const exported = [
        ...source.matchAll(/export async function (\w+)\(\s*db: Db,\s*(\w+): string/g),
      ];
      const count = [...source.matchAll(/export async function /g)].length;
      expect(
        exported.length,
        `${file}: every exported function must start with (db: Db, orgId: string`,
      ).toBe(count);
      for (const m of exported) expect(m[2], `${file}:${m[1]}`).toBe('orgId');
    }
  });
});

describe('role matrix', () => {
  let owner: Account;
  let admin: { cookie: string; userId: string };
  let viewer: { cookie: string; userId: string };

  beforeAll(async () => {
    owner = await signup(env.app, 'Matrix Org');
    admin = await addMemberWithRole(env.app, owner, 'admin');
    viewer = await addMemberWithRole(env.app, owner, 'viewer');
  });

  type Row = {
    name: string;
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
    url: () => string;
    body?: () => unknown;
    owner: number;
    admin: number;
    viewer: number;
  };
  const ghost = randomUUID();
  const rows: Row[] = [
    {
      name: 'GET members',
      method: 'GET',
      url: () => '/v1/members',
      owner: 200,
      admin: 200,
      viewer: 200,
    },
    {
      name: 'GET api-keys',
      method: 'GET',
      url: () => '/v1/api-keys',
      owner: 200,
      admin: 200,
      viewer: 403,
    },
    {
      name: 'POST api-keys',
      method: 'POST',
      url: () => '/v1/api-keys',
      owner: 201,
      admin: 201,
      viewer: 403,
    },
    {
      name: 'GET audit-log',
      method: 'GET',
      url: () => '/v1/audit-log',
      owner: 200,
      admin: 200,
      viewer: 403,
    },
    {
      name: 'POST members (unknown e-mail: permitted roles reach the lookup)',
      method: 'POST',
      url: () => '/v1/members',
      body: () => ({ email: uniqueEmail('nobody'), role: 'viewer' }),
      owner: 404,
      admin: 404,
      viewer: 403,
    },
    {
      name: 'POST members granting owner (owners only)',
      method: 'POST',
      url: () => '/v1/members',
      body: () => ({ email: uniqueEmail('nobody'), role: 'owner' }),
      owner: 404,
      admin: 403,
      viewer: 403,
    },
    {
      name: 'DELETE unknown member',
      method: 'DELETE',
      url: () => `/v1/members/${ghost}`,
      owner: 404,
      admin: 404,
      viewer: 403,
    },
    {
      name: 'PATCH sole owner to admin (last owner is protected; admins may not touch owners)',
      method: 'PATCH',
      url: () => `/v1/members/${owner.userId}`,
      body: () => ({ role: 'admin' }),
      owner: 409,
      admin: 403,
      viewer: 403,
    },
    {
      name: 'DELETE unknown api key',
      method: 'DELETE',
      url: () => `/v1/api-keys/${ghost}`,
      owner: 404,
      admin: 404,
      viewer: 403,
    },
  ];

  for (const row of rows) {
    for (const role of ['owner', 'admin', 'viewer'] as const) {
      it(`${role.padEnd(6)} ${row.name} -> ${row[role]}`, async () => {
        const who = { owner, admin, viewer }[role];
        const res = await call(env.app, {
          method: row.method,
          url: row.url(),
          cookie: who.cookie,
          body: row.body?.(),
        });
        expect(res.status).toBe(row[role]);
      });
    }
    it(`anonymous ${row.name} -> 401`, async () => {
      const res = await call(env.app, { method: row.method, url: row.url(), body: row.body?.() });
      expect(res.status).toBe(401);
    });
  }

  it('lets an owner promote and demote others, and protects the last owner', async () => {
    const extra = await addMemberWithRole(env.app, owner, 'viewer');
    const promote = await call(env.app, {
      method: 'PATCH',
      url: `/v1/members/${extra.userId}`,
      cookie: owner.cookie,
      body: { role: 'owner' },
    });
    expect(promote.status).toBe(200);
    expect(promote.body.role).toBe('owner');
    const demote = await call(env.app, {
      method: 'PATCH',
      url: `/v1/members/${extra.userId}`,
      cookie: owner.cookie,
      body: { role: 'viewer' },
    });
    expect(demote.status).toBe(200);
    const removeSelf = await call(env.app, {
      method: 'DELETE',
      url: `/v1/members/${owner.userId}`,
      cookie: owner.cookie,
    });
    expect(removeSelf.status).toBe(409);
  });
});

describe('audit log', () => {
  it('records who did what, newest first, with cursor pagination', async () => {
    const owner = await signup(env.app, 'Audit Org');
    const viewer = await addMemberWithRole(env.app, owner, 'viewer');
    const key = await createApiKey(env.app, owner.cookie);
    await call(env.app, { method: 'DELETE', url: `/v1/api-keys/${key.id}`, cookie: owner.cookie });
    await call(env.app, {
      method: 'DELETE',
      url: `/v1/members/${viewer.userId}`,
      cookie: owner.cookie,
    });

    const all = await call(env.app, { url: '/v1/audit-log', cookie: owner.cookie });
    expect(all.body.data.map((e: { action: string }) => e.action)).toEqual([
      'member.removed',
      'api_key.revoked',
      'api_key.created',
      'member.added',
      'org.created',
    ]);
    expect(all.body.data[0].actor_id).toBe(owner.userId);

    const first = await call(env.app, { url: '/v1/audit-log?limit=2', cookie: owner.cookie });
    expect(first.body.data).toHaveLength(2);
    expect(first.body.next_cursor).toEqual(expect.any(String));
    const second = await call(env.app, {
      url: `/v1/audit-log?limit=2&cursor=${first.body.next_cursor}`,
      cookie: owner.cookie,
    });
    expect(second.body.data[0].id).toBe(all.body.data[2].id);
    const bad = await call(env.app, { url: '/v1/audit-log?cursor=garbage', cookie: owner.cookie });
    expect(bad.status).toBe(400);
  });
});
