import amqp from 'amqplib';
import type { ConfirmChannel } from 'amqplib';
import { EXCHANGE, declareTopology } from './topology.js';

export interface PublishOptions {
  /** Per-message TTL in milliseconds (used for retry jitter). */
  expirationMs?: number;
  messageId?: string;
  headers?: Record<string, string | number>;
}

/** Resolves only after the broker has confirmed the message; rejects otherwise. */
export interface Publisher {
  publish(routingKey: string, body: Buffer, options?: PublishOptions): Promise<void>;
  close(): Promise<void>;
}

type Connection = Awaited<ReturnType<typeof amqp.connect>>;

/**
 * Publisher with publisher confirms that reconnects lazily: when the broker is down every publish rejects,
 * and the first publish after it is back opens a fresh connection and re-declares the topology.
 */
export class AmqpPublisher implements Publisher {
  private connection: Connection | undefined;
  private channel: ConfirmChannel | undefined;
  private opening: Promise<ConfirmChannel> | undefined;

  constructor(
    private readonly url: string,
    private readonly timeoutMs = 10_000,
  ) {}

  private reset(): void {
    this.connection = undefined;
    this.channel = undefined;
  }

  private async open(): Promise<ConfirmChannel> {
    const connection = await amqp.connect(this.url);
    connection.on('error', () => undefined);
    connection.on('close', () => {
      if (this.connection === connection) this.reset();
    });
    const channel = await connection.createConfirmChannel();
    channel.on('error', () => undefined);
    await declareTopology(channel);
    this.connection = connection;
    this.channel = channel;
    return channel;
  }

  private getChannel(): Promise<ConfirmChannel> {
    if (this.channel) return Promise.resolve(this.channel);
    this.opening ??= this.open().finally(() => {
      this.opening = undefined;
    });
    return this.opening;
  }

  async publish(routingKey: string, body: Buffer, options: PublishOptions = {}): Promise<void> {
    const channel = await this.getChannel();
    const confirmed = new Promise<void>((resolve, reject) => {
      channel.publish(
        EXCHANGE,
        routingKey,
        body,
        {
          persistent: true,
          contentType: 'application/json',
          messageId: options.messageId,
          headers: options.headers,
          expiration: options.expirationMs === undefined ? undefined : String(options.expirationMs),
        },
        (err) => (err ? reject(err instanceof Error ? err : new Error(String(err))) : resolve()),
      );
    });
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('publisher confirm timed out')), this.timeoutMs);
    });
    try {
      await Promise.race([confirmed, timeout]);
    } catch (err) {
      // A channel that failed or timed out is not trusted again; the next publish reconnects.
      const connection = this.connection;
      this.reset();
      connection?.close().catch(() => undefined);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async close(): Promise<void> {
    const connection = this.connection;
    this.reset();
    await connection?.close().catch(() => undefined);
  }
}
