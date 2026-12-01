import { defineConfig } from '@playwright/test';

// The stack (api, worker, dashboard, Postgres, RabbitMQ, Redis) is started by CI or by hand, see README.
export default defineConfig({
  testDir: 'e2e',
  timeout: 90_000,
  expect: { timeout: 15_000 },
  workers: 1,
  fullyParallel: false,
  reporter: [['list']],
  use: {
    baseURL: process.env.DASHBOARD_URL ?? 'http://127.0.0.1:3001',
    viewport: { width: 1280, height: 800 },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
