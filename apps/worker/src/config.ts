import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z.string().url(),
  RABBITMQ_URL: z.string().url(),
  // Same key as the API uses: the worker decrypts endpoint signing secrets with it.
  ENCRYPTION_KEY: z.string().min(1),
  DELIVERY_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(15_000),
  // Messages processed in parallel by one worker.
  DELIVERY_CONCURRENCY: z.coerce.number().int().min(1).max(200).default(10),
  // Consecutive failed messages (within 24 h) after which an endpoint is disabled.
  AUTO_DISABLE_THRESHOLD: z.coerce.number().int().min(1).max(1000).default(5),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    throw new Error(`Invalid configuration: ${problems}`);
  }
  return parsed.data;
}
