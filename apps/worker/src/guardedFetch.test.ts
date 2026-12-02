import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { SsrfError, createSsrfGuard, type Resolver } from '@hookflow/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGuardedFetch } from './guardedFetch.js';

let server: http.Server;
let port: number;
let hits = 0;
beforeAll(async () => {
  server = http.createServer((_req, res) => {
    hits += 1;
    res.end('reached');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const toLoopback: Resolver = async () => [{ address: '127.0.0.1', family: 4 }];

describe('guarded fetch', () => {
  it('connects through the guarded lookup when the address is allowed (development policy)', async () => {
    const guarded = createGuardedFetch(createSsrfGuard({ allowInsecure: true }, toLoopback));
    const before = hits;
    const res = await guarded.fetch(`http://any-name.test:${port}/`);
    expect(await res.text()).toBe('reached');
    expect(hits).toBe(before + 1);
    await guarded.close();
  });

  it('refuses to connect when the name resolves to a forbidden address, without sending anything', async () => {
    const guarded = createGuardedFetch(createSsrfGuard({ allowInsecure: false }, toLoopback));
    const before = hits;
    const err = await guarded.fetch(`http://any-name.test:${port}/`).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    const cause = (err as Error).cause;
    expect(cause).toBeInstanceOf(SsrfError);
    expect((cause as SsrfError).code).toBe('blocked-address');
    expect(hits).toBe(before);
    await guarded.close();
  });

  it('DNS rebinding: a name that passed validation but resolves inside at connect time is refused', async () => {
    let calls = 0;
    const rebinding: Resolver = async () =>
      ++calls === 1
        ? [{ address: '93.184.216.34', family: 4 }]
        : [{ address: '127.0.0.1', family: 4 }];
    const guard = createSsrfGuard({ allowInsecure: false }, rebinding);
    const guarded = createGuardedFetch(guard);
    // https is required in production, but the lookup is what is under test, so ask for it over plain http directly.
    await expect(guard.validateUrl('https://rebind.test/')).resolves.toBeInstanceOf(URL);
    const before = hits;
    const err = await guarded.fetch(`http://rebind.test:${port}/`).catch((e: unknown) => e);
    expect(((err as Error).cause as SsrfError).code).toBe('blocked-address');
    expect(hits).toBe(before);
    await guarded.close();
  });
});
