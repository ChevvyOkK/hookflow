import type { Channel, ConsumeMessage } from 'amqplib';
import { describe, expect, it } from 'vitest';
import { startConsumer } from './consumer.js';

const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** Just enough of an amqplib channel to observe acknowledgements. */
function fakeChannel() {
  const events: string[] = [];
  let deliver: ((msg: ConsumeMessage | null) => void) | undefined;
  const channel = {
    prefetch: async (n: number) => void events.push(`prefetch:${n}`),
    consume: async (_queue: string, cb: (msg: ConsumeMessage | null) => void) => {
      deliver = cb;
      return { consumerTag: 'tag' };
    },
    cancel: async () => void events.push('cancel'),
    ack: () => void events.push('ack'),
    nack: (_m: unknown, _all: boolean, requeue: boolean) =>
      void events.push(`nack:requeue=${requeue}`),
  } as unknown as Channel;
  const push = (body: string): void =>
    deliver?.({ content: Buffer.from(body) } as unknown as ConsumeMessage);
  return { channel, events, push };
}

describe('startConsumer', () => {
  it('acknowledges only after the handler finished', async () => {
    const { channel, events, push } = fakeChannel();
    let release: () => void = () => undefined;
    const consumer = await startConsumer(
      channel,
      'delivery.q',
      5,
      () =>
        new Promise<void>((resolve) => {
          events.push('handler:start');
          release = () => {
            events.push('handler:committed');
            resolve();
          };
        }),
      silent,
    );
    push(JSON.stringify({ deliveryId: 'd1' }));
    await new Promise((r) => setTimeout(r, 10));
    expect(events).toEqual(['prefetch:5', 'handler:start']); // no ack while the attempt is still in flight
    release();
    await consumer.stop();
    expect(events).toEqual(['prefetch:5', 'handler:start', 'handler:committed', 'cancel', 'ack']);
  });

  it('does not acknowledge when the handler throws; the message is requeued', async () => {
    const { channel, events, push } = fakeChannel();
    const consumer = await startConsumer(
      channel,
      'delivery.q',
      1,
      async () => {
        throw new Error('database is down');
      },
      silent,
      1,
    );
    push(JSON.stringify({ deliveryId: 'd1' }));
    await consumer.stop();
    expect(events).not.toContain('ack');
    expect(events).toContain('nack:requeue=true');
  });

  it('rejects an unparseable message without requeue so it lands in dead.q', async () => {
    const { channel, events, push } = fakeChannel();
    let called = false;
    const consumer = await startConsumer(
      channel,
      'delivery.q',
      1,
      async () => {
        called = true;
      },
      silent,
    );
    push('not json');
    push(JSON.stringify({ wrong: 'shape' }));
    await consumer.stop();
    expect(called).toBe(false);
    expect(events.filter((e) => e === 'nack:requeue=false')).toHaveLength(2);
  });
});
