/**
 * Load measurement: ingestion rate and "accepted -> delivered" latency against a running stack
 * (api, worker, Postgres, RabbitMQ, Redis). Everything it prints is measured in this run.
 *
 *   BENCH_RATES        comma separated target rates in messages per second, one open-loop stage each (default 100,250,500,1000)
 *   BENCH_DURATION_S   seconds of sending per stage (default 15)
 *   BENCH_NOTES        free text echoed into the result (e.g. worker concurrency, runner label)
 *   API_URL            default http://127.0.0.1:3000
 *
 * The script also plays the customer: it starts a receiver on 127.0.0.1 that answers 200 at once and stamps every
 * arrival, so the receiver costs almost nothing and its clock is the sender's clock.
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const API = new URL(process.env.API_URL ?? 'http://127.0.0.1:3000');
const RATES = (process.env.BENCH_RATES ?? '100,250,500,1000').split(',').map(Number);
const DURATION_S = Number(process.env.BENCH_DURATION_S ?? 15);
const DRAIN_TIMEOUT_S = Number(process.env.BENCH_DRAIN_TIMEOUT_S ?? 90);
const MAX_INFLIGHT = 2000;
const OUT = process.env.BENCH_OUT ?? 'bench/results.json';

const agent = new http.Agent({ keepAlive: true, maxSockets: 512 });

interface Reply {
  status: number;
  body: string;
  headers: http.IncomingHttpHeaders;
}

function request(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        host: API.hostname,
        port: API.port,
        path,
        method,
        agent,
        headers: {
          ...(payload
            ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
            headers: res.headers,
          }),
        );
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

async function ok<T>(reply: Promise<Reply>, expected: number, what: string): Promise<T> {
  const r = await reply;
  if (r.status !== expected) throw new Error(`${what}: HTTP ${r.status} ${r.body.slice(0, 300)}`);
  return JSON.parse(r.body) as T;
}

const percentile = (sorted: number[], p: number): number | null =>
  sorted.length === 0
    ? null
    : (sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] as number);
const round = (n: number | null, digits = 1): number | null =>
  n === null ? null : Math.round(n * 10 ** digits) / 10 ** digits;
const summary = (values: number[]) => {
  const s = [...values].sort((a, b) => a - b);
  return {
    count: s.length,
    min: round(s[0] ?? null),
    p50: round(percentile(s, 50)),
    p95: round(percentile(s, 95)),
    p99: round(percentile(s, 99)),
    max: round(s[s.length - 1] ?? null),
  };
};
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function main(): Promise<void> {
  // Receiver: stamps arrivals by webhook-id (equal to the message id).
  const arrivals = new Map<string, number[]>();
  const receiver = http.createServer((req, res) => {
    const id = String(req.headers['webhook-id'] ?? '');
    const at = performance.now();
    req.resume();
    req.on('end', () => {
      const list = arrivals.get(id);
      if (list) list.push(at);
      else arrivals.set(id, [at]);
      res.statusCode = 200;
      res.end('ok');
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  const receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hook`;

  // Fixture through the public API: user, event type, application, API key, one endpoint.
  const email = `bench-${Date.now()}@example.com`;
  const signup = await request('POST', '/v1/auth/signup', {
    email,
    password: 'correct-horse-battery',
    orgName: 'Bench',
  });
  if (signup.status !== 201) throw new Error(`signup: HTTP ${signup.status} ${signup.body}`);
  const cookie = String(signup.headers['set-cookie']?.[0] ?? '').split(';')[0] as string;
  const auth = { cookie };
  await ok(
    request('POST', '/v1/event-types', { name: 'bench.event', schema: {} }, auth),
    201,
    'event type',
  );
  const application = await ok<{ id: string }>(
    request('POST', '/v1/apps', { name: 'Bench app' }, auth),
    201,
    'application',
  );
  const key = await ok<{ key: string }>(
    request('POST', '/v1/api-keys', undefined, auth),
    201,
    'api key',
  );
  await ok(
    request('POST', `/v1/apps/${application.id}/endpoints`, { url: receiverUrl }, auth),
    201,
    'endpoint',
  );
  const bearer = { authorization: `Bearer ${key.key}` };
  const send = (n: number): Promise<Reply> =>
    request(
      'POST',
      `/v1/apps/${application.id}/messages`,
      { event_type: 'bench.event', payload: { n, text: 'x'.repeat(200) } },
      bearer,
    );

  // Warm-up (not measured): connections, JIT, prepared statements, queues.
  const warm: string[] = [];
  for (let i = 0; i < 200; i++) {
    const r = await send(i);
    if (r.status !== 201) throw new Error(`warm-up: HTTP ${r.status} ${r.body.slice(0, 200)}`);
    warm.push((JSON.parse(r.body) as { id: string }).id);
  }
  const warmDeadline = Date.now() + 30_000;
  while (warm.some((id) => !arrivals.has(id))) {
    if (Date.now() > warmDeadline) throw new Error('warm-up deliveries did not arrive within 30 s');
    await sleep(100);
  }
  arrivals.clear();

  interface Sent {
    id: string;
    started: number;
    accepted: number;
  }

  /** One stage: open loop at `rate` messages per second for DURATION_S, then wait for every accepted message. */
  async function runStage(rate: number) {
    arrivals.clear();
    const accepted: Sent[] = [];
    const failures: Record<string, number> = {};
    let issued = 0;
    let inflight = 0;
    let skippedForBackpressure = 0;
    const runStart = performance.now();
    const total = rate * DURATION_S;

    const fire = (n: number): void => {
      const started = performance.now();
      inflight += 1;
      send(n)
        .then(
          (r) => {
            const now = performance.now();
            if (r.status === 201) {
              accepted.push({
                id: (JSON.parse(r.body) as { id: string }).id,
                started,
                accepted: now,
              });
            } else {
              failures[`HTTP ${r.status}`] = (failures[`HTTP ${r.status}`] ?? 0) + 1;
            }
          },
          (err: unknown) => {
            const k = err instanceof Error ? err.message.slice(0, 60) : 'error';
            failures[k] = (failures[k] ?? 0) + 1;
          },
        )
        .finally(() => {
          inflight -= 1;
        });
    };

    while (issued < total) {
      const due = Math.min(total, Math.floor(((performance.now() - runStart) / 1000) * rate));
      while (issued < due) {
        if (inflight >= MAX_INFLIGHT) {
          // The server cannot keep up: count the message as not sent instead of queueing without bound.
          skippedForBackpressure += 1;
          issued += 1;
          continue;
        }
        fire(issued++);
      }
      await sleep(2);
    }
    while (inflight > 0) await sleep(5);
    const sendWindowS = (performance.now() - runStart) / 1000;

    const drainStart = performance.now();
    while (performance.now() - drainStart < DRAIN_TIMEOUT_S * 1000) {
      if (accepted.every((m) => arrivals.has(m.id))) break;
      await sleep(100);
    }
    const lastArrival = Math.max(0, ...[...arrivals.values()].flat());
    const delivered = accepted.filter((m) => arrivals.has(m.id));
    const first = (id: string): number => (arrivals.get(id) as number[])[0] as number;

    return {
      targetRatePerSecond: rate,
      ingestion: {
        targetMessages: total,
        accepted: accepted.length,
        rejectedOrFailed: failures,
        notSentBecauseOfBackpressure: skippedForBackpressure,
        sendWindowSeconds: round(sendWindowS, 2),
        acceptedPerSecond: round(accepted.length / sendWindowS, 1),
        apiResponseMs: summary(accepted.map((m) => m.accepted - m.started)),
      },
      delivery: {
        delivered: delivered.length,
        missing: accepted.length - delivered.length,
        duplicateDeliveries: [...arrivals.values()].filter((l) => l.length > 1).length,
        deliveredPerSecond: round(
          delivered.length / ((lastArrival - runStart) / 1000 || Number.POSITIVE_INFINITY),
          1,
        ),
        secondsFromFirstSendToLastArrival: round((lastArrival - runStart) / 1000, 2),
        // accepted = the moment the 201 reached the load generator; started = just before the request was written.
        acceptedToDeliveredMs: summary(delivered.map((m) => first(m.id) - m.accepted)),
        requestStartToDeliveredMs: summary(delivered.map((m) => first(m.id) - m.started)),
      },
    };
  }

  const stages = [];
  for (const rate of RATES) {
    const stage = await runStage(rate);
    stages.push(stage);
    console.error(
      `stage ${rate}/s: accepted ${stage.ingestion.acceptedPerSecond}/s, delivered ${stage.delivery.delivered}/${stage.ingestion.accepted}, ` +
        `accepted->delivered p50/p95/p99 = ${stage.delivery.acceptedToDeliveredMs.p50}/${stage.delivery.acceptedToDeliveredMs.p95}/${stage.delivery.acceptedToDeliveredMs.p99} ms`,
    );
  }

  const result = {
    measuredAt: new Date().toISOString(),
    hardware: {
      cpuModel: os.cpus()[0]?.model.trim(),
      logicalCpus: os.cpus().length,
      memoryGiB: round(os.totalmem() / 1024 ** 3, 1),
      os: `${os.platform()} ${os.release()}`,
      node: process.version,
      note: 'api, worker, receiver, load generator, Postgres, RabbitMQ and Redis all share this machine',
    },
    config: {
      ratesPerSecond: RATES,
      sendSecondsPerStage: DURATION_S,
      endpointsPerMessage: 1,
      payloadBytesApprox: 230,
      notes: process.env.BENCH_NOTES ?? '',
    },
    stages,
  };

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify(result, null, 2));

  receiver.close();
  agent.destroy();
  const missing = stages.reduce((n, st) => n + st.delivery.missing, 0);
  if (missing > 0 || stages.every((st) => st.ingestion.accepted === 0)) {
    console.error(
      `FAILED: ${missing} accepted messages were not delivered within ${DRAIN_TIMEOUT_S} s`,
    );
    process.exit(1);
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
