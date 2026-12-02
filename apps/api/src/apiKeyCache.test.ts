import type { Redis } from 'ioredis';
import { describe, expect, it } from 'vitest';
import { ApiKeyCache } from './apiKeyCache.js';

/** The few Redis commands the cache uses, with SET ... NX / EX semantics. */
function fakeRedis(failing = false) {
  const store = new Map<string, string>();
  const ttls = new Map<string, number>();
  const redis = {
    async get(key: string) {
      if (failing) throw new Error('down');
      return store.get(key) ?? null;
    },
    async set(key: string, value: string, ...args: Array<string | number>) {
      if (failing) throw new Error('down');
      if (args.includes('NX') && store.has(key)) return null;
      store.set(key, value);
      const ex = args.indexOf('EX');
      if (ex !== -1) ttls.set(key, Number(args[ex + 1]));
      return 'OK';
    },
  };
  return { redis: redis as unknown as Redis, store, ttls };
}

const row = { id: 'k1', org_id: 'o1', key_hash: Buffer.from('ab'.repeat(32), 'hex') };

describe('ApiKeyCache', () => {
  it('stores an active key (hash only, with a TTL) and returns it with a Buffer hash', async () => {
    const { redis, store, ttls } = fakeRedis();
    const cache = new ApiKeyCache(redis, 60);
    expect(await cache.get('hfk_a')).toBeUndefined();
    await cache.set('hfk_a', row);
    expect(ttls.get('apikey:hfk_a')).toBe(60);
    expect(store.get('apikey:hfk_a')).not.toContain('secret');
    const hit = await cache.get('hfk_a');
    expect(hit).not.toBe('revoked');
    expect(hit).toMatchObject({ id: 'k1', org_id: 'o1' });
    expect(Buffer.isBuffer((hit as typeof row).key_hash)).toBe(true);
    expect((hit as typeof row).key_hash.equals(row.key_hash)).toBe(true);
  });

  it('revocation overwrites the entry with a tombstone', async () => {
    const { redis } = fakeRedis();
    const cache = new ApiKeyCache(redis);
    await cache.set('hfk_a', row);
    await cache.markRevoked('hfk_a');
    expect(await cache.get('hfk_a')).toBe('revoked');
  });

  it('a reader that loaded the key before the revocation cannot resurrect it (SET NX)', async () => {
    const { redis } = fakeRedis();
    const cache = new ApiKeyCache(redis);
    // reader: miss, goes to Postgres and sees the key as active ...
    expect(await cache.get('hfk_a')).toBeUndefined();
    // ... meanwhile the key is revoked and the tombstone written ...
    await cache.markRevoked('hfk_a');
    // ... and only now the slow reader stores what it read.
    await cache.set('hfk_a', row);
    expect(await cache.get('hfk_a')).toBe('revoked');
  });

  it('throttles last_used_at updates to once per minute per key', async () => {
    const { redis } = fakeRedis();
    const cache = new ApiKeyCache(redis);
    expect(await cache.shouldTouch('k1')).toBe(true);
    expect(await cache.shouldTouch('k1')).toBe(false);
    expect(await cache.shouldTouch('k2')).toBe(true);
  });

  it('degrades to "no cache" when Redis fails, and reports the error', async () => {
    const errors: unknown[] = [];
    const cache = new ApiKeyCache(fakeRedis(true).redis, 60, (e) => errors.push(e));
    expect(await cache.get('hfk_a')).toBeUndefined();
    await expect(cache.set('hfk_a', row)).resolves.toBeUndefined();
    await expect(cache.markRevoked('hfk_a')).resolves.toBeUndefined();
    expect(await cache.shouldTouch('k1')).toBe(true);
    expect(errors).toHaveLength(4);
  });
});
