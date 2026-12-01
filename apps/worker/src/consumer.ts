import type { Channel, ConsumeMessage } from 'amqplib';

export interface ConsumerLogger {
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

export interface Consumer {
  /** Stops taking new messages and waits for the ones being processed. */
  stop(): Promise<void>;
}

/**
 * Consumes `queue` with manual acknowledgements: a message is acked only after `handle` returned, which
 * (see processDelivery) is after the attempt row is committed. A thrown error leaves the message unacked for
 * redelivery; an unparseable body is rejected without requeue so the queue's DLX moves it to dead.q.
 */
export async function startConsumer(
  channel: Channel,
  queue: string,
  prefetch: number,
  handle: (deliveryId: string) => Promise<unknown>,
  logger: ConsumerLogger,
  redeliveryPauseMs = 1000,
): Promise<Consumer> {
  await channel.prefetch(prefetch);
  const inFlight = new Set<Promise<void>>();

  const onMessage = (msg: ConsumeMessage | null): void => {
    if (!msg) return;
    const work = (async () => {
      let deliveryId: string;
      try {
        const parsed = JSON.parse(msg.content.toString()) as { deliveryId?: unknown };
        if (typeof parsed.deliveryId !== 'string') throw new Error('deliveryId missing');
        deliveryId = parsed.deliveryId;
      } catch (err) {
        logger.error({ err }, 'unparseable queue message, sending to dead.q');
        channel.nack(msg, false, false);
        return;
      }
      try {
        const result = await handle(deliveryId);
        logger.info({ deliveryId, result }, 'delivery processed');
        channel.ack(msg);
      } catch (err) {
        logger.error(
          { err, deliveryId },
          'delivery processing failed, message will be redelivered',
        );
        // A short pause keeps a broken dependency (database down) from turning redelivery into a hot loop.
        await new Promise((resolve) => setTimeout(resolve, redeliveryPauseMs));
        try {
          channel.nack(msg, false, true);
        } catch {
          // the channel is gone; the broker requeues unacked messages by itself
        }
      }
    })();
    inFlight.add(work);
    void work.finally(() => inFlight.delete(work));
  };

  const { consumerTag } = await channel.consume(queue, onMessage, { noAck: false });
  return {
    async stop() {
      await channel.cancel(consumerTag).catch(() => undefined);
      await Promise.allSettled([...inFlight]);
    },
  };
}
