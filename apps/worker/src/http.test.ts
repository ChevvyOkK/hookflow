import { describe, expect, it } from 'vitest';
import { MAX_RESPONSE_BYTES, postWebhook, readCapped } from './http.js';

const fakeFetch =
  (make: () => Response | Promise<Response>): typeof fetch =>
  async () =>
    make();

describe('readCapped', () => {
  it('keeps at most 4096 bytes of a larger body', async () => {
    const text = await readCapped(new Response('x'.repeat(10_000)));
    expect(text).toHaveLength(MAX_RESPONSE_BYTES);
  });

  it('returns a short body unchanged and an empty body as an empty string', async () => {
    expect(await readCapped(new Response('hello'))).toBe('hello');
    expect(await readCapped(new Response(null))).toBe('');
  });

  it('stops reading an endless stream instead of buffering it', async () => {
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(1024).fill(65));
      },
    });
    const text = await readCapped(new Response(endless));
    expect(text).toHaveLength(MAX_RESPONSE_BYTES);
    expect(pulled).toBeLessThan(20);
  });

  it('removes NUL characters that PostgreSQL text cannot store', async () => {
    expect(await readCapped(new Response('a\u0000b'))).toBe('ab');
  });
});

describe('postWebhook', () => {
  const base = { url: 'https://example.test/hook', headers: {}, body: '{}', timeoutMs: 200 };

  it('reports 2xx as success with the status and body', async () => {
    const out = await postWebhook({
      ...base,
      fetchImpl: fakeFetch(() => new Response('ok', { status: 200 })),
    });
    expect(out).toMatchObject({ success: true, status: 200, body: 'ok', error: null });
  });

  it.each([500, 503, 404, 429, 302])(
    'reports status %i as failure and keeps the response',
    async (status) => {
      const out = await postWebhook({
        ...base,
        fetchImpl: fakeFetch(() => new Response('nope', { status })),
      });
      expect(out).toMatchObject({ success: false, status, body: 'nope', error: null });
    },
  );

  it('does not follow redirects', async () => {
    let seen: RequestInit | undefined;
    await postWebhook({
      ...base,
      fetchImpl: async (_url, init) => {
        seen = init;
        return new Response(null, {
          status: 301,
          headers: { location: 'http://169.254.169.254/' },
        });
      },
    });
    expect(seen?.redirect).toBe('manual');
  });

  it('turns a network error into an error string without a status', async () => {
    const out = await postWebhook({
      ...base,
      fetchImpl: async () => {
        throw new TypeError('fetch failed', {
          cause: new Error('connect ECONNREFUSED 127.0.0.1:9'),
        });
      },
    });
    expect(out).toMatchObject({ success: false, status: null, body: null });
    expect(out.error).toMatch(/fetch failed: connect ECONNREFUSED/);
  });

  it('times out a receiver that never answers', async () => {
    const out = await postWebhook({
      ...base,
      timeoutMs: 100,
      fetchImpl: (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    });
    expect(out).toMatchObject({ success: false, status: null });
    expect(out.error).toBe('timeout after 100 ms');
  });
});
