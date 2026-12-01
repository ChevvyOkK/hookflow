import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  decryptSecret,
  encryptSecret,
  generateSigningSecret,
  parseEncryptionKey,
} from './crypto.js';

describe('AES-256-GCM secret encryption', () => {
  const key = randomBytes(32);

  it('round-trips and uses a fresh IV each time', () => {
    const secret = Buffer.from('top secret');
    const a = encryptSecret(key, secret);
    const b = encryptSecret(key, secret);
    expect(a.equals(b)).toBe(false);
    expect(decryptSecret(key, a).toString()).toBe('top secret');
  });

  it('does not store the plaintext', () => {
    const blob = encryptSecret(key, Buffer.from('plaintext-marker'));
    expect(blob.includes(Buffer.from('plaintext-marker'))).toBe(false);
  });

  it('fails on tampering and on a wrong key', () => {
    const blob = encryptSecret(key, Buffer.from('x'.repeat(32)));
    const tampered = Buffer.from(blob);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 1;
    expect(() => decryptSecret(key, tampered)).toThrow();
    expect(() => decryptSecret(randomBytes(32), blob)).toThrow();
    expect(() => decryptSecret(key, Buffer.alloc(5))).toThrow(/too short/);
  });

  it('validates the key length', () => {
    expect(parseEncryptionKey(key.toString('base64')).equals(key)).toBe(true);
    expect(() => parseEncryptionKey(Buffer.alloc(16).toString('base64'))).toThrow(/32 bytes/);
  });

  it('generates a displayable signing secret', () => {
    const { raw, display } = generateSigningSecret();
    expect(raw).toHaveLength(32);
    expect(display.startsWith('whsec_')).toBe(true);
    expect(Buffer.from(display.slice(6), 'base64').equals(raw)).toBe(true);
  });
});
