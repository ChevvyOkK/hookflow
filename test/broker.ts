import net from 'node:net';
import amqp from 'amqplib';
import { DEAD_QUEUE, DELIVERY_QUEUE, buildTopology, declareTopology } from '@hookflow/core';
import type { Publisher, PublishOptions } from '@hookflow/core';
import { rabbitUrl } from './helpers.js';

export const hasBroker = rabbitUrl !== '';

export function amqpTarget(url = rabbitUrl): { host: string; port: number } {
  const u = new URL(url);
  return { host: u.hostname, port: Number(u.port || 5672) };
}

/** `amqp://user:pass@host:port` with another host and port (used to route through the proxy). */
export function amqpUrlVia(port: number, url = rabbitUrl): string {
  const u = new URL(url);
  u.hostname = '127.0.0.1';
  u.port = String(port);
  return u.toString();
}

/**
 * A TCP forwarder in front of the broker. stop() cuts every connection and refuses new ones, which is what
 * the application sees when RabbitMQ goes away; start() brings the same address back.
 */
export class TcpProxy {
  private server: net.Server | undefined;
  private readonly sockets = new Set<net.Socket>();
  port = 0;

  constructor(private readonly target: { host: string; port: number }) {}

  async start(): Promise<void> {
    const server = net.createServer((client) => {
      const upstream = net.connect(this.target.port, this.target.host);
      for (const s of [client, upstream]) {
        this.sockets.add(s);
        s.on('close', () => this.sockets.delete(s));
        s.on('error', () => {
          client.destroy();
          upstream.destroy();
        });
      }
      client.pipe(upstream);
      upstream.pipe(client);
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.port, '127.0.0.1', resolve);
    });
    this.port = (server.address() as net.AddressInfo).port;
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    const server = this.server;
    this.server = undefined;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** Records every successfully published delivery id, then delegates (or no-ops when there is no broker). */
export class RecordingPublisher implements Publisher {
  readonly published: string[] = [];
  constructor(private readonly inner?: Publisher) {}

  async publish(routingKey: string, body: Buffer, options?: PublishOptions): Promise<void> {
    if (this.inner) await this.inner.publish(routingKey, body, options);
    else await new Promise((resolve) => setTimeout(resolve, 1));
    this.published.push((JSON.parse(body.toString()) as { deliveryId: string }).deliveryId);
  }

  async close(): Promise<void> {
    await this.inner?.close();
  }
}

export async function withChannel<T>(
  fn: (channel: amqp.Channel) => Promise<T>,
  url = rabbitUrl,
): Promise<T> {
  const connection = await amqp.connect(url);
  try {
    const channel = await connection.createChannel();
    await declareTopology(channel);
    return await fn(channel);
  } finally {
    await connection.close();
  }
}

/** Empties every queue so a test starts from a known broker state. */
export async function purgeAllQueues(): Promise<void> {
  await withChannel(async (ch) => {
    for (const q of buildTopology().queues) await ch.purgeQueue(q.name);
  });
}

/** Takes every message currently in the queue (acknowledging them) and returns the bodies. */
export async function drainQueue(queue: string = DELIVERY_QUEUE): Promise<string[]> {
  return withChannel(async (ch) => {
    const bodies: string[] = [];
    for (;;) {
      const msg = await ch.get(queue, { noAck: true });
      if (!msg) return bodies;
      bodies.push(msg.content.toString());
    }
  });
}

export const deadQueue = DEAD_QUEUE;
