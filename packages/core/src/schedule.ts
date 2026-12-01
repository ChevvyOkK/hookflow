import { RETRY_DELAYS_MS, retryRoutingKey } from './topology.js';

/** First attempt plus one attempt after each of the six retry delays. */
export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;

/** A retry waits for 80-100 % of the base delay (see ADR 0004 for why jitter only shortens the delay). */
export const JITTER_FRACTION = 0.2;

export type NextStep =
  | { kind: 'retry'; routingKey: string; queueDelayMs: number; expirationMs: number }
  | { kind: 'dead' };

/**
 * Decides what happens after a failed attempt. `attemptsMade` counts the attempt that just failed (1-based).
 * The message goes to the retry queue whose TTL is the base delay and carries a per-message expiration
 * in [base * (1 - JITTER_FRACTION), base]; RabbitMQ expires it at whichever comes first.
 */
export function nextStep(attemptsMade: number, random: () => number = Math.random): NextStep {
  if (attemptsMade >= MAX_ATTEMPTS) return { kind: 'dead' };
  const tier = RETRY_DELAYS_MS[Math.max(0, attemptsMade - 1)];
  if (!tier) return { kind: 'dead' };
  const expirationMs = Math.max(1, Math.round(tier.ms * (1 - JITTER_FRACTION * random())));
  return {
    kind: 'retry',
    routingKey: retryRoutingKey(tier.label),
    queueDelayMs: tier.ms,
    expirationMs,
  };
}
