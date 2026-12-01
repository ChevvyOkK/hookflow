import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Tests run against the TypeScript sources of the workspace packages, so no build step is needed first.
const src = (p: string): string => fileURLToPath(new URL(p, import.meta.url));

// Needs real Postgres and RabbitMQ (DATABASE_URL, RABBITMQ_URL); runs in CI, see .github/workflows/ci.yml.
export default defineConfig({
  resolve: {
    alias: {
      '@hookflow/core': src('./packages/core/src/index.ts'),
      '@hookflow/sdk': src('./packages/sdk/src/index.ts'),
    },
  },
  test: {
    include: ['test/**/*.int.test.ts'],
    testTimeout: 20_000,
    // Files share one database and one broker; running them one at a time keeps assertions about global state honest.
    fileParallelism: false,
  },
});
