import {
  AmqpPublisher,
  createSsrfGuard,
  DELIVERY_QUEUE,
  declareTopology,
  parseEncryptionKey,
  runRelay,
} from '@hookflow/core';
import amqp from 'amqplib';
import pg from 'pg';
import { pino } from 'pino';
import { loadConfig } from './config.js';
import { startConsumer } from './consumer.js';
import { processDelivery } from './delivery.js';
import { createGuardedFetch } from './guardedFetch.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = pino({ level: config.LOG_LEVEL, base: { service: 'worker' } });
  const encryptionKey = parseEncryptionKey(config.ENCRYPTION_KEY);

  const pool = new pg.Pool({
    connectionString: config.DATABASE_URL,
    max: config.DELIVERY_CONCURRENCY + 5,
  });
  await pool.query('SELECT 1');
  logger.info('postgres connected');

  const connection = await amqp.connect(config.RABBITMQ_URL);
  const channel = await connection.createChannel();
  const topology = await declareTopology(channel);
  logger.info({ queues: topology.queues.map((q) => q.name) }, 'rabbitmq topology declared');

  // One confirming publisher for everything the worker publishes: outbox relay, retries, dead letters.
  const publisher = new AmqpPublisher(config.RABBITMQ_URL);

  const stopRelay = new AbortController();
  const relay = runRelay(
    { pool, publisher, logger, listen: { connectionString: config.DATABASE_URL } },
    stopRelay.signal,
  );

  // Outside production http:// and loopback/private targets are allowed so receivers on localhost work.
  const guard = createSsrfGuard({ allowInsecure: config.NODE_ENV !== 'production' });
  const guarded = createGuardedFetch(guard);
  logger.info({ allowInsecureTargets: guard.policy.allowInsecure }, 'ssrf policy');

  const deps = {
    pool,
    logger,
    publisher,
    encryptionKey,
    timeoutMs: config.DELIVERY_TIMEOUT_MS,
    autoDisableThreshold: config.AUTO_DISABLE_THRESHOLD,
    guard,
    fetchImpl: guarded.fetch,
  };
  const consumer = await startConsumer(
    channel,
    DELIVERY_QUEUE,
    config.DELIVERY_CONCURRENCY,
    (deliveryId) => processDelivery(deps, deliveryId),
    logger,
  );

  let stopping = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'shutting down');
    try {
      // Stop taking work, let in-flight deliveries finish and ack, then close everything.
      await consumer.stop();
      stopRelay.abort();
      await relay;
      await publisher.close();
      await guarded.close();
      await channel.close();
      await connection.close();
      await pool.end();
      process.exit(0);
    } catch (err) {
      logger.error({ err }, 'error during shutdown');
      process.exit(1);
    }
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));

  connection.on('close', () => {
    if (stopping) return;
    // Unacked messages return to the queue by themselves; the supervisor restarts the process.
    logger.error('rabbitmq connection lost');
    process.exit(1);
  });
  connection.on('error', (err: unknown) => logger.error({ err }, 'rabbitmq connection error'));

  logger.info('worker ready (outbox relay and delivery consumer running)');
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
