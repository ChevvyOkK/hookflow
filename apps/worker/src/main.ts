import amqp from 'amqplib';
import pg from 'pg';
import { pino } from 'pino';
import { loadConfig } from './config.js';
import { declareTopology } from './topology.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = pino({ level: config.LOG_LEVEL, base: { service: 'worker' } });

  const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 5 });
  await pool.query('SELECT 1');
  logger.info('postgres connected');

  const connection = await amqp.connect(config.RABBITMQ_URL);
  const channel = await connection.createChannel();
  const topology = await declareTopology(channel);
  logger.info({ queues: topology.queues.map((q) => q.name) }, 'rabbitmq topology declared');

  let stopping = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, 'shutting down');
    try {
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
    logger.error('rabbitmq connection lost');
    process.exit(1);
  });
  connection.on('error', (err: unknown) => logger.error({ err }, 'rabbitmq connection error'));

  logger.info('worker ready (no delivery logic yet: milestone M4)');
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
