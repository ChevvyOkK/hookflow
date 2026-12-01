import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SignatureError, sign, signatureHeaders, verify } from './index.js';

const rawKey = Buffer.from('0123456789abcdef0123456789abcdef');
const secret = `whsec_${rawKey.toString('base64')}`;
const body = '{"type":"user.created","data":{"id":1}}';
const ts = 1_700_000_000;
const at = (offsetSeconds: number): { now: number } => ({ now: (ts + offsetSeconds) * 1000 });

describe('sign / verify', () => {
  it('round-trips', () => {
    const headers = signatureHeaders(secret, 'msg_1', ts, body);
    expect(headers['webhook-signature']).toMatch(/^v1,[A-Za-z0-9+/]+=*$/);
    expect(() => verify(secret, headers, body, at(0))).not.toThrow();
  });

  it('signs "id.timestamp.body" with HMAC-SHA256 over the decoded secret', () => {
    const expected = createHmac('sha256', rawKey).update(`msg_1.${ts}.${body}`).digest('base64');
    expect(sign(secret, 'msg_1', ts, body)).toBe(`v1,${expected}`);
    expect(sign(secret, 'msg_2', ts, body)).not.toBe(sign(secret, 'msg_1', ts, body));
  });

  it('rejects a tampered body, id or timestamp', () => {
    const h = signatureHeaders(secret, 'msg_1', ts, body);
    expect(() => verify(secret, h, body + ' ', at(0))).toThrow(SignatureError);
    expect(() => verify(secret, { ...h, 'webhook-id': 'msg_2' }, body, at(0))).toThrow(
      SignatureError,
    );
    expect(() =>
      verify(secret, { ...h, 'webhook-timestamp': String(ts + 1) }, body, at(0)),
    ).toThrow(SignatureError);
  });

  it('rejects a wrong secret', () => {
    const h = signatureHeaders(secret, 'msg_1', ts, body);
    const other = `whsec_${Buffer.from('another-secret-another-secret-12').toString('base64')}`;
    expect(() => verify(other, h, body, at(0))).toThrow(/no matching signature/);
  });

  it('enforces the timestamp tolerance in both directions', () => {
    const h = signatureHeaders(secret, 'msg_1', ts, body);
    expect(() => verify(secret, h, body, at(299))).not.toThrow();
    expect(() => verify(secret, h, body, at(301))).toThrow(/tolerance/);
    expect(() => verify(secret, h, body, at(-301))).toThrow(/tolerance/);
    expect(() => verify(secret, h, body, { ...at(3600), toleranceSeconds: 7200 })).not.toThrow();
  });

  it('accepts any of several space-separated signatures (secret rotation)', () => {
    const h = signatureHeaders(secret, 'msg_1', ts, body);
    const combined = { ...h, 'webhook-signature': `v1,AAAA v2,zzzz ${h['webhook-signature']}` };
    expect(() => verify(secret, combined, body, at(0))).not.toThrow();
  });

  it('reports missing headers', () => {
    expect(() => verify(secret, {}, body)).toThrow(/missing webhook-id/);
    expect(() => verify(secret, { 'webhook-id': 'x' }, body)).toThrow(/missing webhook-timestamp/);
  });
});
