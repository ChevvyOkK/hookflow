/**
 * Writes docs/openapi.json from the route schemas (the same document the API serves at GET /openapi.json).
 * No database or broker is needed: routes are registered but never called.
 * CI runs `npm run openapi` and fails when the committed file is stale.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pino } from 'pino';
import { buildApp } from '../apps/api/src/app.js';
import type { Ctx } from '../apps/api/src/auth.js';

const app = buildApp({
  logger: pino({ level: 'silent' }),
  checks: {
    postgres: async () => undefined,
    redis: async () => undefined,
    rabbitmq: async () => undefined,
  },
  healthTimeoutMs: 100,
  ctx: {} as unknown as Ctx,
});
await app.ready();
const out = path.join('docs', 'openapi.json');
fs.writeFileSync(out, `${JSON.stringify(app.swagger(), null, 2)}\n`);
await app.close();
console.log(`wrote ${out}`);
