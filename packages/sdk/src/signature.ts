import { createHmac, timingSafeEqual } from 'node:crypto';

/** Headers HookFlow sends with every delivery (names follow the Standard Webhooks specification). */
export type WebhookHeaders = {
  'webhook-id': string;
  'webhook-timestamp': string;
  'webhook-signature': string;
};

export interface VerifyOptions {
  /** Maximum allowed difference between now and the signed timestamp, in seconds. Default 300. */
  toleranceSeconds?: number;
  /** Clock override for tests, in milliseconds since epoch. */
  now?: number;
}

export class SignatureError extends Error {
  override readonly name = 'SignatureError';
}

const SECRET_PREFIX = 'whsec_';

/** `whsec_<base64>` is the form shown to users; the HMAC key is the decoded bytes. */
function secretBytes(secret: string): Buffer {
  const encoded = secret.startsWith(SECRET_PREFIX) ? secret.slice(SECRET_PREFIX.length) : secret;
  const key = Buffer.from(encoded, 'base64');
  if (key.length === 0) throw new SignatureError('empty signing secret');
  return key;
}

function mac(secret: string, id: string, timestamp: string, body: string): Buffer {
  return createHmac('sha256', secretBytes(secret)).update(`${id}.${timestamp}.${body}`).digest();
}

/** Returns `v1,<base64 HMAC-SHA256 of "id.timestamp.body">`. */
export function sign(secret: string, id: string, timestampSeconds: number, body: string): string {
  return `v1,${mac(secret, id, String(timestampSeconds), body).toString('base64')}`;
}

export function signatureHeaders(
  secret: string,
  id: string,
  timestampSeconds: number,
  body: string,
): WebhookHeaders {
  return {
    'webhook-id': id,
    'webhook-timestamp': String(timestampSeconds),
    'webhook-signature': sign(secret, id, timestampSeconds, body),
  };
}

/**
 * Verifies a received webhook. `body` must be the raw request body exactly as received (not re-serialized JSON).
 * Throws SignatureError when headers are missing, the timestamp is outside the tolerance window, or no
 * signature matches. The signature header may carry several space-separated `v1,...` values (secret rotation).
 */
export function verify(
  secret: string,
  headers: Record<string, string | string[] | undefined>,
  body: string,
  options: VerifyOptions = {},
): void {
  const get = (name: string): string => {
    const raw = headers[name];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (!value) throw new SignatureError(`missing ${name} header`);
    return value;
  };
  const id = get('webhook-id');
  const timestamp = get('webhook-timestamp');
  const signatures = get('webhook-signature');

  const ts = Number(timestamp);
  if (!Number.isInteger(ts)) throw new SignatureError('invalid webhook-timestamp');
  const tolerance = options.toleranceSeconds ?? 300;
  const nowSeconds = Math.floor((options.now ?? Date.now()) / 1000);
  if (Math.abs(nowSeconds - ts) > tolerance) {
    throw new SignatureError('webhook-timestamp outside the tolerance window');
  }

  const expected = mac(secret, id, timestamp, body);
  for (const candidate of signatures.split(' ')) {
    const [version, value] = candidate.split(',');
    if (version !== 'v1' || !value) continue;
    const received = Buffer.from(value, 'base64');
    if (received.length === expected.length && timingSafeEqual(received, expected)) return;
  }
  throw new SignatureError('no matching signature');
}
