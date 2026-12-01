import type { Channel } from 'amqplib';

/** Single direct exchange; every queue below is bound to it by its own routing key. */
export const EXCHANGE = 'hookflow';

export const DELIVERY_QUEUE = 'delivery.q';
export const DEAD_QUEUE = 'dead.q';

/**
 * Retry schedule from the spec: 5 s -> 5 min -> 30 min -> 2 h -> 5 h -> 10 h.
 * One queue per delay: a queue-level TTL keeps expiry strictly ordered inside the queue
 * (per-message TTL would block behind the head of the queue).
 */
export const RETRY_DELAYS_MS = [
  { label: '5s', ms: 5_000 },
  { label: '5m', ms: 5 * 60_000 },
  { label: '30m', ms: 30 * 60_000 },
  { label: '2h', ms: 2 * 3_600_000 },
  { label: '5h', ms: 5 * 3_600_000 },
  { label: '10h', ms: 10 * 3_600_000 },
] as const;

export interface QueueSpec {
  name: string;
  routingKey: string;
  arguments: Record<string, string | number>;
}

export interface Topology {
  exchange: string;
  queues: QueueSpec[];
}

export function retryRoutingKey(label: string): string {
  return `retry.${label}`;
}

export function buildTopology(): Topology {
  const queues: QueueSpec[] = [
    {
      name: DELIVERY_QUEUE,
      routingKey: 'delivery',
      // Rejected (nack, requeue=false) deliveries go to the dead-letter queue.
      arguments: { 'x-dead-letter-exchange': EXCHANGE, 'x-dead-letter-routing-key': 'dead' },
    },
    ...RETRY_DELAYS_MS.map(({ label, ms }): QueueSpec => ({
      name: `delivery.retry.${label}`,
      routingKey: retryRoutingKey(label),
      // No consumers: a message waits out the TTL, then is dead-lettered back to delivery.q.
      arguments: {
        'x-message-ttl': ms,
        'x-dead-letter-exchange': EXCHANGE,
        'x-dead-letter-routing-key': 'delivery',
      },
    })),
    { name: DEAD_QUEUE, routingKey: 'dead', arguments: {} },
  ];
  return { exchange: EXCHANGE, queues };
}

export async function declareTopology(
  channel: Pick<Channel, 'assertExchange' | 'assertQueue' | 'bindQueue'>,
): Promise<Topology> {
  const topology = buildTopology();
  await channel.assertExchange(topology.exchange, 'direct', { durable: true });
  for (const q of topology.queues) {
    await channel.assertQueue(q.name, { durable: true, arguments: q.arguments });
    await channel.bindQueue(q.name, topology.exchange, q.routingKey);
  }
  return topology;
}
