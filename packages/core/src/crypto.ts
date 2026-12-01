import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const IV_BYTES = 12;
const TAG_BYTES = 16;

/** Parses the 32-byte AES-256 key from its base64 form (the ENCRYPTION_KEY env variable). */
export function parseEncryptionKey(base64: string): Buffer {
  const key = Buffer.from(base64, 'base64');
  if (key.length !== 32) {
    throw new Error(`ENCRYPTION_KEY must be 32 bytes in base64 (got ${key.length} bytes)`);
  }
  return key;
}

/** AES-256-GCM. Layout of the result: iv (12) | auth tag (16) | ciphertext. A fresh random IV per call. */
export function encryptSecret(key: Buffer, plaintext: Buffer): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
}

/** Throws if the data was modified or the key is wrong (GCM authentication failure). */
export function decryptSecret(key: Buffer, blob: Buffer): Buffer {
  if (blob.length < IV_BYTES + TAG_BYTES) throw new Error('ciphertext too short');
  const decipher = createDecipheriv('aes-256-gcm', key, blob.subarray(0, IV_BYTES));
  decipher.setAuthTag(blob.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  return Buffer.concat([decipher.update(blob.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]);
}

/** A new endpoint signing secret: 32 CSPRNG bytes, shown to the user as `whsec_<base64>`. */
export function generateSigningSecret(): { raw: Buffer; display: string } {
  const raw = randomBytes(32);
  return { raw, display: `whsec_${raw.toString('base64')}` };
}
