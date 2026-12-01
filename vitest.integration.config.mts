import { defineConfig } from 'vitest/config';

// Needs real Postgres and RabbitMQ (DATABASE_URL, RABBITMQ_URL); runs in CI, see .github/workflows/ci.yml.
export default defineConfig({
  test: {
    include: ['test/**/*.int.test.ts'],
    testTimeout: 20_000,
  },
});
