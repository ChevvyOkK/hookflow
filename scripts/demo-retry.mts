import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { createHookFlowClient, verify } from '@hookflow/sdk';

const port = Number(process.env.HOOKFLOW_DEMO_PORT ?? 3000);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('HOOKFLOW_DEMO_PORT must be a valid loopback port');
}
const apiUrl = `http://127.0.0.1:${port}`;
const eventType = 'demo.retry';
const maxBodyBytes = 4096;
const hits: { webhookId: string; status: number }[] = [];
let secret: string | undefined;
const receiver = createServer({ requestTimeout: 5000 }, async (request, response) => {
  if (request.method !== 'POST' || request.url !== '/hook' || !secret) {
    response.writeHead(404).end();
    request.resume();
    return;
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for await (const chunk of request as AsyncIterable<Buffer>) {
      bytes += chunk.length;
      if (bytes <= maxBodyBytes) chunks.push(chunk);
    }
    if (bytes > maxBodyBytes) {
      response.writeHead(413).end();
      return;
    }
    verify(secret, request.headers, Buffer.concat(chunks).toString('utf8'));
    const webhookId = request.headers['webhook-id'];
    assert.equal(typeof webhookId, 'string');
    const status = hits.length === 0 ? 500 : 200;
    hits.push({ webhookId: webhookId as string, status });
    response.writeHead(status).end(status === 500 ? 'Try later' : 'OK');
  } catch {
    response.writeHead(400).end();
  }
});

type Attempt = { response_status: number | null; duration_ms: number | null; started_at: string };
let cookie: string | undefined;
let revokeKey: string | undefined;
let disableEndpoint: string | undefined;

async function request(path: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', body?: object) {
  const headers = new Headers();
  if (cookie) headers.set('cookie', cookie);
  if (body) headers.set('content-type', 'application/json');
  const response = await fetch(new URL(path, apiUrl), {
    method,
    headers,
    body: body && JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`${method} ${path} failed with HTTP ${response.status}`);
  }
  return response;
}

receiver.listen(0, '127.0.0.1');
await once(receiver, 'listening');
try {
  const signup = await request('/v1/auth/signup', 'POST', {
    email: `demo-${randomUUID()}@example.test`,
    password: randomBytes(24).toString('hex'),
    orgName: 'HookFlow retry demo',
  });
  cookie = signup.headers.get('set-cookie')?.match(/^hf_session=[^;]+/)?.[0];
  await signup.body?.cancel();
  assert.ok(cookie, 'API did not create a demo session');

  const application = (await (
    await request('/v1/apps', 'POST', { name: 'Retry demo' })
  ).json()) as { id: string };
  const appPath = `/v1/apps/${application.id}`;
  await (await request('/v1/event-types', 'POST', { name: eventType })).body?.cancel();
  const targetPort = (receiver.address() as AddressInfo).port;
  const endpoint = (await (
    await request(`${appPath}/endpoints`, 'POST', {
      url: `http://127.0.0.1:${targetPort}/hook`,
      event_filter: [eventType],
    })
  ).json()) as { id: string; secret: string };
  secret = endpoint.secret;
  disableEndpoint = `${appPath}/endpoints/${endpoint.id}`;

  const key = (await (await request('/v1/api-keys', 'POST')).json()) as { id: string; key: string };
  revokeKey = `/v1/api-keys/${key.id}`;
  const sender = createHookFlowClient({ apiUrl, apiKey: key.key });
  const input = {
    application: application.id,
    eventType,
    payload: { demo: true },
    idempotencyKey: randomUUID(),
  };
  const accepted = await sender.sendEvent({ ...input, signal: AbortSignal.timeout(5000) });
  const repeated = await sender.sendEvent({ ...input, signal: AbortSignal.timeout(5000) });
  assert.equal(accepted.replayed, false);
  assert.equal(accepted.deliveries, 1);
  assert.equal(repeated.replayed, true);
  assert.equal(repeated.messageId, accepted.messageId);

  const attemptsPath = `/v1/messages/${accepted.messageId}/attempts`;
  const deadline = performance.now() + 30_000;
  let attempts: Attempt[] = [];
  while (performance.now() < deadline) {
    const result = (await (await request(attemptsPath, 'GET')).json()) as { data: Attempt[] };
    attempts = result.data;
    if (attempts.length >= 2) break;
    await delay(500);
  }
  assert.deepEqual(
    attempts.map(({ response_status }) => response_status),
    [500, 200],
  );
  assert.deepEqual(
    hits.map(({ status }) => status),
    [500, 200],
  );
  assert.ok(hits.every(({ webhookId }) => webhookId === accepted.messageId));

  const message = (await (await request(`/v1/messages/${accepted.messageId}`, 'GET')).json()) as {
    deliveries: { status: string }[];
  };
  assert.deepEqual(
    message.deliveries.map(({ status }) => status),
    ['succeeded'],
  );
  console.log(
    JSON.stringify(
      {
        eventType,
        messageId: accepted.messageId,
        replayed: repeated.replayed,
        deliveryStatus: 'succeeded',
        verifiedSignatures: hits.length,
        attempts: attempts.map(({ response_status, duration_ms, started_at }) => ({
          status: response_status,
          durationMs: duration_ms,
          startedAt: started_at,
        })),
      },
      null,
      2,
    ),
  );
} finally {
  const closed = once(receiver, 'close');
  receiver.close();
  receiver.closeAllConnections();
  await closed;
  const cleanup = [];
  if (revokeKey) cleanup.push(request(revokeKey, 'DELETE'));
  if (disableEndpoint) cleanup.push(request(disableEndpoint, 'PATCH', { disabled: true }));
  const settled = await Promise.allSettled(cleanup);
  for (const result of settled) {
    if (result.status === 'fulfilled') await result.value.body?.cancel();
    else {
      console.error(`Demo cleanup failed: ${String(result.reason)}`);
      process.exitCode = 1;
    }
  }
}
