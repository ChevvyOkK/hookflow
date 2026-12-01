import { describe, expect, it } from 'vitest';
import { createPasswordHasher } from './passwords.js';
import { ROLES, can, type Permission, type Role } from './rbac.js';
import {
  generateApiKey,
  generateSessionToken,
  parseApiKey,
  secretMatches,
  sha256,
} from './tokens.js';

describe('rbac matrix', () => {
  const expected: Record<Role, Permission[]> = {
    owner: ['read', 'write', 'manage_keys', 'manage_members', 'grant_owner', 'read_audit'],
    admin: ['read', 'write', 'manage_keys', 'manage_members', 'read_audit'],
    viewer: ['read'],
  };
  const all: Permission[] = [
    'read',
    'write',
    'manage_keys',
    'manage_members',
    'grant_owner',
    'read_audit',
  ];

  it.each(ROLES)('%s has exactly its permissions', (role) => {
    for (const p of all) expect(can(role, p)).toBe(expected[role].includes(p));
  });
});

describe('api keys', () => {
  it('generates 32 random bytes, a lookup prefix and a SHA-256 hash of the secret only', () => {
    const { key, prefix, hash } = generateApiKey();
    const parsed = parseApiKey(key);
    expect(parsed?.prefix).toBe(prefix);
    expect(Buffer.from(parsed?.secret ?? '', 'base64url')).toHaveLength(32);
    expect(hash.equals(sha256(parsed?.secret ?? ''))).toBe(true);
    expect(hash).toHaveLength(32);
  });

  it('never repeats', () => {
    expect(generateApiKey().key).not.toBe(generateApiKey().key);
  });

  it('verifies the secret and rejects a different one', () => {
    const a = generateApiKey();
    const b = generateApiKey();
    expect(secretMatches(parseApiKey(a.key)?.secret ?? '', a.hash)).toBe(true);
    expect(secretMatches(parseApiKey(b.key)?.secret ?? '', a.hash)).toBe(false);
  });

  it.each([
    '',
    'hfk_abc',
    'hfk_0123456789ab_short',
    'xxx_0123456789ab_' + 'A'.repeat(43),
    'hfk_0123456789ab-' + 'A'.repeat(43),
  ])('rejects malformed key %j', (bad) => {
    expect(parseApiKey(bad)).toBeNull();
  });
});

describe('session tokens', () => {
  it('stores only a hash of the cookie value', () => {
    const { token, hash } = generateSessionToken();
    expect(token.length).toBeGreaterThanOrEqual(43);
    expect(hash.equals(sha256(token))).toBe(true);
  });
});

describe('password hasher', () => {
  const hasher = createPasswordHasher({ memoryCost: 1024, timeCost: 2, parallelism: 1 });

  it('produces argon2id hashes that verify', async () => {
    const hash = await hasher.hash('correct horse battery staple');
    expect(hash.startsWith('$argon2id$')).toBe(true);
    expect(await hasher.verify(hash, 'correct horse battery staple')).toBe(true);
    expect(await hasher.verify(hash, 'wrong')).toBe(false);
  });

  it('treats a garbage hash as a failed verification instead of throwing', async () => {
    expect(await hasher.verify('not-a-hash', 'x')).toBe(false);
  });
});
