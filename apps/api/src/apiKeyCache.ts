import type { Redis } from 'ioredis';
import type { ApiKeyAuthRow } from './repos/accounts.js';

const TOMBSTONE = 'revoked';

export type CachedKey = Pick<ApiKeyAuthRow, 'id' | 'org_id' | 'key_hash'>;

/**
 * Redis cache for the API key lookup that every API-key request would otherwise do against Postgres.
 *
 * - Only active keys are cached, as `{id, org_id, key_hash}` (the hash, never the key), for `ttlSeconds`.
 * - Revoking writes a TOMBSTONE under the same key for the same TTL, and populating uses SET NX, so a reader that loaded
 *   the key from Postgres just before the revoke can never overwrite the tombstone with a stale "active" entry.
 * - Every Redis failure degrades to "no cache": the caller falls back to Postgres, which stays the source of truth.
 */
export class ApiKeyCache {
  constructor(
    private readonly redis: Redis,
    private readonly ttlSeconds = 60,
    private readonly onError: (err: unknown) => void = () => undefined,
  ) {}

  private key(prefix: string): string {
    return `apikey:${prefix}`;
  }

  async get(prefix: string): Promise<CachedKey | 'revoked' | undefined> {
    try {
      const raw = await this.redis.get(this.key(prefix));
      if (raw === null) return undefined;
      if (raw === TOMBSTONE) return 'revoked';
      const v = JSON.parse(raw) as { id: string; org_id: string; key_hash: string };
      return { id: v.id, org_id: v.org_id, key_hash: Buffer.from(v.key_hash, 'hex') };
    } catch (err) {
      this.onError(err);
      return undefined;
    }
  }

  async set(prefix: string, row: CachedKey): Promise<void> {
    try {
      const value = JSON.stringify({
        id: row.id,
        org_id: row.org_id,
        key_hash: row.key_hash.toString('hex'),
      });
      await this.redis.set(this.key(prefix), value, 'EX', this.ttlSeconds, 'NX');
    } catch (err) {
      this.onError(err);
    }
  }

  /** Call after the revocation committed in Postgres. */
  async markRevoked(prefix: string): Promise<void> {
    try {
      await this.redis.set(this.key(prefix), TOMBSTONE, 'EX', this.ttlSeconds);
    } catch (err) {
      // The entry then lives until its TTL (at most ttlSeconds) before Postgres is consulted again.
      this.onError(err);
    }
  }

  /** True at most once per minute per key, so last_used_at is not written on every request. */
  async shouldTouch(id: string): Promise<boolean> {
    try {
      return (await this.redis.set(`apikey-touch:${id}`, '1', 'EX', 60, 'NX')) === 'OK';
    } catch (err) {
      this.onError(err);
      return true;
    }
  }
}
