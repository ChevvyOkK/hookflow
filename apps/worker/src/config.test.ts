import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

const valid = {
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  RABBITMQ_URL: 'amqp://guest:guest@localhost:5672',
  ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
};

describe('worker loadConfig', () => {
  it('accepts a valid environment and applies the delivery defaults from the spec', () => {
    const cfg = loadConfig(valid);
    expect(cfg.LOG_LEVEL).toBe('info');
    expect(cfg.DELIVERY_TIMEOUT_MS).toBe(15_000);
    expect(cfg.AUTO_DISABLE_THRESHOLD).toBe(5);
  });

  it('rejects a missing broker url and a missing encryption key, naming both', () => {
    expect(() => loadConfig({ DATABASE_URL: 'postgres://localhost/db' })).toThrowError(
      /RABBITMQ_URL.*ENCRYPTION_KEY|ENCRYPTION_KEY.*RABBITMQ_URL/s,
    );
  });
});
