import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const sha256 = (value: string | Buffer): Buffer =>
  createHash('sha256').update(value).digest();

/** Session cookie value: 32 CSPRNG bytes. Only its SHA-256 is stored. */
export function generateSessionToken(): { token: string; hash: Buffer } {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: sha256(token) };
}

/**
 * API key: `hfk_<12 hex>_<43 base64url>`. The prefix is the lookup handle (unique column, shown in lists);
 * the secret part is 32 CSPRNG bytes and only its SHA-256 is stored.
 */
export function generateApiKey(): { key: string; prefix: string; hash: Buffer } {
  const prefix = `hfk_${randomBytes(6).toString('hex')}`;
  const secret = randomBytes(32).toString('base64url');
  return { key: `${prefix}_${secret}`, prefix, hash: sha256(secret) };
}

const API_KEY_RE = /^(hfk_[0-9a-f]{12})_([A-Za-z0-9_-]{43})$/;

export function parseApiKey(key: string): { prefix: string; secret: string } | null {
  const m = API_KEY_RE.exec(key);
  return m ? { prefix: m[1] as string, secret: m[2] as string } : null;
}

/** Compares SHA-256 digests in constant time (both are always 32 bytes). */
export function secretMatches(secret: string, storedHash: Buffer): boolean {
  const candidate = sha256(secret);
  return storedHash.length === candidate.length && timingSafeEqual(candidate, storedHash);
}
