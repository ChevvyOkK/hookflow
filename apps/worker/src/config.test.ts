import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

describe('worker loadConfig', () => {
  it('accepts a valid environment', () => {
    const cfg = loadConfig({
      DATABASE_URL: 'postgres://u:p@localhost:5432/db',
      RABBITMQ_URL: 'amqp://guest:guest@localhost:5672',
    });
    expect(cfg.LOG_LEVEL).toBe('info');
  });

  it('rejects a missing broker url', () => {
    expect(() => loadConfig({ DATABASE_URL: 'postgres://localhost/db' })).toThrowError(
      /RABBITMQ_URL/,
    );
  });
});
