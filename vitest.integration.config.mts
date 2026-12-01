import { defineConfig } from 'vitest/config';

// Needs real Postgres and RabbitMQ (DATABASE_URL, RABBITMQ_URL); runs in CI, see .github/workflows/ci.yml.
export default defineConfig({
  test: {
    include: ['test/**/*.int.test.ts'],
    testTimeout: 20_000,
    // Files share one database and one broker; running them one at a time keeps assertions about global state honest.
    fileParallelism: false,
  },
});
