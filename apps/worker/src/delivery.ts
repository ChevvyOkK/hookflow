import { SsrfError, decryptSecret, nextStep, type Publisher, type SsrfGuard } from '@hookflow/core';
import { signatureHeaders } from '@hookflow/sdk';
import type pg from 'pg';
import { postWebhook, type HttpOutcome } from './http.js';

export interface DeliveryDeps {
  pool: pg.Pool;
  logger?: { info(obj: object, msg: string): void };
  /** Used for retry and dead-letter publications; resolves only after the broker confirmed. */
  publisher: Publisher;
  encryptionKey: Buffer;
  timeoutMs: number;
  /** Consecutive failed messages (within 24 h) after which an endpoint is switched off. */
  autoDisableThreshold: number;
  /** Re-checks the endpoint URL right before the request; the fetch implementation must connect through guard.lookup. */
  guard: SsrfGuard;
  fetchImpl?: typeof fetch;
  random?: () => number;
}

interface DeliveryContext {
  id: string;
  status: 'pending' | 'succeeded' | 'failed';
  attempt_count: number;
  message_id: string;
  event_type: string;
  payload: unknown;
  message_created_at: Date;
  endpoint_id: string;
  url: string;
  secret: Buffer;
  disabled_at: Date | null;
}

export type DeliveryResult =
  | { kind: 'skipped'; reason: 'missing' | 'not-pending' }
  | { kind: 'endpoint-disabled' }
  | { kind: 'succeeded'; attempt: number }
  | { kind: 'retry-scheduled'; attempt: number; routingKey: string }
  | { kind: 'dead'; attempt: number };

const FAILURE_WINDOW = "interval '24 hours'";

/** A blocked URL is a failed attempt like any other (retried, then dead-lettered); nothing is sent. */
async function send(
  deps: DeliveryDeps,
  url: string,
  signed: Record<string, string>,
  body: string,
): Promise<HttpOutcome> {
  try {
    await deps.guard.validateUrl(url);
  } catch (err) {
    if (!(err instanceof SsrfError)) throw err;
    return {
      status: null,
      body: null,
      error: `blocked by the SSRF policy: ${err.message}`.slice(0, 1000),
      durationMs: 0,
      success: false,
    };
  }
  return postWebhook({
    url,
    headers: {
      'content-type': 'application/json',
      'user-agent': 'HookFlow-Webhooks/1.0',
      ...signed,
    },
    body,
    timeoutMs: deps.timeoutMs,
    fetchImpl: deps.fetchImpl,
  });
}

/** The envelope receivers get; `id` equals the webhook-id header so a receiver can deduplicate on either. */
export function buildBody(
  ctx: Pick<DeliveryContext, 'message_id' | 'event_type' | 'payload' | 'message_created_at'>,
): string {
  return JSON.stringify({
    id: ctx.message_id,
    type: ctx.event_type,
    timestamp: ctx.message_created_at.toISOString(),
    data: ctx.payload,
  });
}

async function loadContext(
  pool: pg.Pool,
  deliveryId: string,
): Promise<DeliveryContext | undefined> {
  const { rows } = await pool.query<DeliveryContext>(
    `SELECT d.id, d.status, d.attempt_count, d.message_id,
            m.event_type, m.payload, m.created_at AS message_created_at,
            e.id AS endpoint_id, e.url, e.secret, e.disabled_at
       FROM deliveries d
       JOIN messages  m ON m.id = d.message_id
       JOIN endpoints e ON e.id = d.endpoint_id
      WHERE d.id = $1`,
    [deliveryId],
  );
  return rows[0];
}

async function inTx<T>(pool: pg.Pool, fn: (tx: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * One delivery attempt, start to finish. Returns only after the attempt row is committed (and, for a retry or
 * a dead letter, after the broker confirmed the follow-up message), so the caller may acknowledge the queue
 * message. If anything throws, the caller must NOT acknowledge: the broker redelivers and the attempt is redone.
 */
export async function processDelivery(
  deps: DeliveryDeps,
  deliveryId: string,
): Promise<DeliveryResult> {
  const ctx = await loadContext(deps.pool, deliveryId);
  if (!ctx) return { kind: 'skipped', reason: 'missing' };
  // A redelivered or duplicated queue message for a finished delivery is simply dropped.
  if (ctx.status !== 'pending') return { kind: 'skipped', reason: 'not-pending' };

  if (ctx.disabled_at) {
    await inTx(deps.pool, async (tx) => {
      await tx.query(
        `INSERT INTO attempts (delivery_id, duration_ms, error) VALUES ($1, 0, 'endpoint is disabled')`,
        [ctx.id],
      );
      await tx.query(
        "UPDATE deliveries SET status = 'failed', next_attempt_at = NULL WHERE id = $1",
        [ctx.id],
      );
    });
    return { kind: 'endpoint-disabled' };
  }

  const secret = `whsec_${decryptSecret(deps.encryptionKey, ctx.secret).toString('base64')}`;
  const body = buildBody(ctx);
  const signed = signatureHeaders(secret, ctx.message_id, Math.floor(Date.now() / 1000), body);
  const startedAt = new Date();
  const outcome = await send(deps, ctx.url, signed, body);

  const attempt = ctx.attempt_count + 1;
  const step = outcome.success ? undefined : nextStep(attempt, deps.random);
  const followUp = await recordOutcome(deps, ctx, attempt, startedAt, outcome, step);
  if (followUp?.kind === 'stale') return { kind: 'skipped', reason: 'not-pending' };

  deps.logger?.info(
    {
      deliveryId,
      messageId: ctx.message_id,
      attempt,
      durationMs: outcome.durationMs,
      responseStatus: outcome.status,
      success: outcome.success,
    },
    'delivery attempt recorded',
  );

  if (outcome.success) return { kind: 'succeeded', attempt };
  if (followUp?.kind === 'retry') {
    await deps.publisher.publish(
      followUp.routingKey,
      Buffer.from(JSON.stringify({ deliveryId: ctx.id })),
      {
        expirationMs: followUp.expirationMs,
        messageId: ctx.id,
      },
    );
    return { kind: 'retry-scheduled', attempt, routingKey: followUp.routingKey };
  }
  await deps.publisher.publish(
    'dead',
    Buffer.from(
      JSON.stringify({
        deliveryId: ctx.id,
        messageId: ctx.message_id,
        endpointId: ctx.endpoint_id,
        attempts: attempt,
        lastStatus: outcome.status,
        lastError: outcome.error,
      }),
    ),
    { messageId: ctx.id },
  );
  return { kind: 'dead', attempt };
}

type FollowUp = ReturnType<typeof nextStep> | { kind: 'stale' };

/** Everything that must be durable before the queue message is acknowledged, in one transaction. */
async function recordOutcome(
  deps: DeliveryDeps,
  ctx: DeliveryContext,
  attempt: number,
  startedAt: Date,
  outcome: HttpOutcome,
  step: ReturnType<typeof nextStep> | undefined,
): Promise<FollowUp | undefined> {
  return inTx(deps.pool, async (tx) => {
    // Lock the row and re-check: two workers can hold the same queue message after a redelivery race.
    const locked = await tx.query<{ status: string; attempt_count: number }>(
      'SELECT status, attempt_count FROM deliveries WHERE id = $1 FOR UPDATE',
      [ctx.id],
    );
    const row = locked.rows[0];
    if (!row || row.status !== 'pending' || row.attempt_count !== ctx.attempt_count) {
      return { kind: 'stale' };
    }

    await tx.query(
      `INSERT INTO attempts (delivery_id, started_at, duration_ms, response_status, response_body, error)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [ctx.id, startedAt, outcome.durationMs, outcome.status, outcome.body, outcome.error],
    );

    if (outcome.success) {
      await tx.query(
        `UPDATE deliveries SET status = 'succeeded', attempt_count = $2, next_attempt_at = NULL WHERE id = $1`,
        [ctx.id, attempt],
      );
      await tx.query(
        'UPDATE endpoints SET consecutive_failures = 0, first_failure_at = NULL WHERE id = $1',
        [ctx.endpoint_id],
      );
      return undefined;
    }

    if (step?.kind === 'retry') {
      await tx.query(
        `UPDATE deliveries SET attempt_count = $2,
                next_attempt_at = now() + ($3 * interval '1 millisecond')
          WHERE id = $1`,
        [ctx.id, attempt, step.expirationMs],
      );
      return step;
    }

    // Attempts exhausted: the delivery is failed, and the endpoint's failure streak grows.
    await tx.query(
      `UPDATE deliveries SET status = 'failed', attempt_count = $2, next_attempt_at = NULL WHERE id = $1`,
      [ctx.id, attempt],
    );
    await tx.query(
      `UPDATE endpoints SET
          consecutive_failures = CASE WHEN first_failure_at IS NULL OR first_failure_at < now() - ${FAILURE_WINDOW}
                                      THEN 1 ELSE consecutive_failures + 1 END,
          first_failure_at     = CASE WHEN first_failure_at IS NULL OR first_failure_at < now() - ${FAILURE_WINDOW}
                                      THEN now() ELSE first_failure_at END
        WHERE id = $1`,
      [ctx.endpoint_id],
    );
    await tx.query(
      `UPDATE endpoints SET disabled_at = COALESCE(disabled_at, now())
        WHERE id = $1 AND consecutive_failures >= $2`,
      [ctx.endpoint_id, deps.autoDisableThreshold],
    );
    return { kind: 'dead' };
  });
}
