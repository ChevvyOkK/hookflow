import { expect, it, vi } from 'vitest';
import { createHookFlowClient, HookFlowApiError } from './client.js';

const input = { application: 'shop', eventType: 'invoice.paid', payload: { amount: 5 } };

it('sends the API shape, preserves an idempotency key and rejects redirects', async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
    new Response(JSON.stringify({ id: 'm1', deliveries: 3 }), {
      status: 201,
      headers: { 'x-request-id': 'req-1' },
    }),
  );
  const client = createHookFlowClient({
    apiUrl: 'https://hookflow.example',
    apiKey: 'example',
    fetchImpl,
  });
  const signal = new AbortController().signal;
  await expect(
    client.sendEvent({ ...input, signal, idempotencyKey: 'invoice-9' }),
  ).resolves.toEqual({
    messageId: 'm1',
    deliveries: 3,
    replayed: false,
    requestId: 'req-1',
  });
  const [url, options] = fetchImpl.mock.calls[0]!;
  expect(String(url)).toBe('https://hookflow.example/v1/apps/shop/messages');
  expect(options).toMatchObject({ method: 'POST', redirect: 'error', signal });
  expect(new Headers(options?.headers).get('authorization')).toBe('Bearer example');
  expect(new Headers(options?.headers).get('idempotency-key')).toBe('invoice-9');
  expect(options?.body).toBe(
    JSON.stringify({ event_type: 'invoice.paid', payload: { amount: 5 } }),
  );
});

it('exposes rate limit metadata without including response bodies or credentials in the error', async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
    new Response('response details', {
      status: 429,
      headers: { 'x-request-id': 'req-2', 'retry-after': '5' },
    }),
  );
  const client = createHookFlowClient({
    apiUrl: 'https://hookflow.example',
    apiKey: 'example',
    fetchImpl,
  });
  const error = await client.sendEvent(input).catch((err: unknown) => err);
  expect(error).toBeInstanceOf(HookFlowApiError);
  expect(error).toMatchObject({
    status: 429,
    requestId: 'req-2',
    retryAfter: '5',
    message: 'HookFlow API returned HTTP 429',
  });
});

it('rejects a malformed successful response', async () => {
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValue(Response.json({ id: 'm1', deliveries: -1 }));
  const client = createHookFlowClient({
    apiUrl: 'https://hookflow.example',
    apiKey: 'example',
    fetchImpl,
  });
  await expect(client.sendEvent(input)).rejects.toThrow('invalid event acknowledgment');
});
