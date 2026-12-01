import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

const valid = {
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  RABBITMQ_URL: 'amqp://guest:guest@localhost:5672',
  ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
};

describe('api loadConfig', () => {
  it('applies defaults and coerces numbers', () => {
    const cfg = loadConfig({ ...valid, PORT: '8080' });
    expect(cfg.PORT).toBe(8080);
    expect(cfg.HOST).toBe('0.0.0.0');
    expect(cfg.LOG_LEVEL).toBe('info');
    expect(cfg.NODE_ENV).toBe('development');
  });

  it('reports every missing or invalid variable at once', () => {
    expect(() => loadConfig({ PORT: '70000', DATABASE_URL: 'nope' })).toThrowError(
      /PORT.*DATABASE_URL.*REDIS_URL.*RABBITMQ_URL|DATABASE_URL.*PORT|PORT/s,
    );
    let message = '';
    try {
      loadConfig({ PORT: '70000', DATABASE_URL: 'nope' });
    } catch (e) {
      message = (e as Error).message;
    }
    for (const name of ['PORT', 'DATABASE_URL', 'REDIS_URL', 'RABBITMQ_URL', 'ENCRYPTION_KEY']) {
      expect(message).toContain(name);
    }
  });

  it('rejects unknown log levels', () => {
    expect(() => loadConfig({ ...valid, LOG_LEVEL: 'loud' })).toThrowError(/LOG_LEVEL/);
  });
});
