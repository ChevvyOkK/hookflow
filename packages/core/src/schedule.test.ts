import { describe, expect, it } from 'vitest';
import { JITTER_FRACTION, MAX_ATTEMPTS, nextStep } from './schedule.js';
import { RETRY_DELAYS_MS } from './topology.js';

describe('nextStep', () => {
  it('allows seven attempts: the first one and one per retry queue', () => {
    expect(MAX_ATTEMPTS).toBe(7);
  });

  it('walks the schedule 5s -> 5m -> 30m -> 2h -> 5h -> 10h and then gives up', () => {
    const keys: string[] = [];
    for (let n = 1; n < MAX_ATTEMPTS; n++) {
      const step = nextStep(n, () => 0);
      expect(step.kind).toBe('retry');
      if (step.kind === 'retry') keys.push(step.routingKey);
    }
    expect(keys).toEqual([
      'retry.5s',
      'retry.5m',
      'retry.30m',
      'retry.2h',
      'retry.5h',
      'retry.10h',
    ]);
    expect(nextStep(MAX_ATTEMPTS)).toEqual({ kind: 'dead' });
    expect(nextStep(MAX_ATTEMPTS + 3)).toEqual({ kind: 'dead' });
  });

  it('keeps jitter within [80 %, 100 %] of the queue TTL, never above it', () => {
    for (let n = 1; n < MAX_ATTEMPTS; n++) {
      const base = RETRY_DELAYS_MS[n - 1]?.ms ?? 0;
      for (const r of [0, 0.25, 0.5, 0.999999]) {
        const step = nextStep(n, () => r);
        if (step.kind !== 'retry') throw new Error('expected retry');
        expect(step.queueDelayMs).toBe(base);
        expect(step.expirationMs).toBeLessThanOrEqual(base);
        expect(step.expirationMs).toBeGreaterThanOrEqual(Math.round(base * (1 - JITTER_FRACTION)));
      }
    }
  });

  it('uses the full base delay when the random source returns 0', () => {
    const step = nextStep(1, () => 0);
    expect(step).toMatchObject({ expirationMs: 5000 });
  });
});
