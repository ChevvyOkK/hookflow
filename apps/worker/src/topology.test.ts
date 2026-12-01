import { describe, expect, it } from 'vitest';
import {
  DEAD_QUEUE,
  DELIVERY_QUEUE,
  EXCHANGE,
  RETRY_DELAYS_MS,
  buildTopology,
  declareTopology,
} from './topology.js';

describe('buildTopology', () => {
  const { queues } = buildTopology();
  const byName = new Map(queues.map((q) => [q.name, q]));
  const retryQueues = queues.filter((q) => q.name.startsWith('delivery.retry.'));

  it('declares delivery.q, dead.q and six retry queues', () => {
    expect(queues).toHaveLength(8);
    expect(byName.has(DELIVERY_QUEUE)).toBe(true);
    expect(byName.has(DEAD_QUEUE)).toBe(true);
    expect(retryQueues).toHaveLength(RETRY_DELAYS_MS.length);
  });

  it('follows the retry schedule from the spec', () => {
    expect(retryQueues.map((q) => q.arguments['x-message-ttl'])).toEqual([
      5_000, 300_000, 1_800_000, 7_200_000, 18_000_000, 36_000_000,
    ]);
  });

  it('dead-letters every retry queue back to delivery.q', () => {
    for (const q of retryQueues) {
      expect(q.arguments['x-dead-letter-exchange']).toBe(EXCHANGE);
      expect(q.arguments['x-dead-letter-routing-key']).toBe(byName.get(DELIVERY_QUEUE)?.routingKey);
    }
  });

  it('sends rejected deliveries to dead.q', () => {
    expect(byName.get(DELIVERY_QUEUE)?.arguments['x-dead-letter-routing-key']).toBe(
      byName.get(DEAD_QUEUE)?.routingKey,
    );
  });

  it('uses unique routing keys', () => {
    const keys = queues.map((q) => q.routingKey);
    expect(new Set(keys).size).toBe(keys.length);
  });
});

describe('declareTopology', () => {
  it('asserts the exchange, then every queue and its binding', async () => {
    const calls: string[] = [];
    const channel = {
      assertExchange: async (name: string, type: string) => {
        calls.push(`exchange:${name}:${type}`);
        return { exchange: name };
      },
      assertQueue: async (name: string) => {
        calls.push(`queue:${name}`);
        return { queue: name, messageCount: 0, consumerCount: 0 };
      },
      bindQueue: async (name: string, _exchange: string, key: string) => {
        calls.push(`bind:${name}:${key}`);
        return {};
      },
    };
    await declareTopology(channel);
    expect(calls[0]).toBe('exchange:hookflow:direct');
    expect(calls.filter((c) => c.startsWith('queue:'))).toHaveLength(8);
    expect(calls).toContain('bind:dead.q:dead');
    expect(calls).toContain('bind:delivery.retry.5s:retry.5s');
  });
});
