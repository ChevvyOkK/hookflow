import amqp from 'amqplib';
import { Redis } from 'ioredis';
import pg from 'pg';
import type { Config } from './config.js';
import type { Checks } from './health.js';

export interface Dependencies {
  pool: pg.Pool;
  redis: Redis;
  checks: Checks;
  close(): Promise<void>;
}

/** Real dependency probes. Pool and Redis client are long-lived; AMQP is probed with a short-lived connection. */
export function createDependencies(config: Config): Dependencies {
  const pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 10 });
  const redis = new Redis(config.REDIS_URL, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
  });
  // Without a listener ioredis would log an unhandled 'error' event on every failed reconnect.
  redis.on('error', () => undefined);

  return {
    pool,
    redis,
    checks: {
      postgres: async () => {
        await pool.query('SELECT 1');
      },
      redis: async () => {
        if (redis.status === 'wait') await redis.connect();
        await redis.ping();
      },
      rabbitmq: async () => {
        const connection = await amqp.connect(config.RABBITMQ_URL);
        await connection.close();
      },
    },
    async close() {
      await pool.end();
      redis.disconnect();
    },
  };
}
