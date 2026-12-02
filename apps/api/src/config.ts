import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  RABBITMQ_URL: z.string().url(),
  // 32 random bytes in base64: openssl rand -base64 32
  ENCRYPTION_KEY: z.string().min(1),
  HEALTH_TIMEOUT_MS: z.coerce.number().int().min(100).max(30_000).default(2000),
  SESSION_TTL_HOURS: z.coerce
    .number()
    .int()
    .min(1)
    .max(24 * 90)
    .default(24 * 7),
  // Rate limits (token buckets in Redis): sustained requests per second and burst size.
  RATE_LIMIT_IP_RPS: z.coerce.number().positive().max(100_000).default(50),
  RATE_LIMIT_IP_BURST: z.coerce.number().int().min(1).max(1_000_000).default(100),
  RATE_LIMIT_KEY_RPS: z.coerce.number().positive().max(100_000).default(100),
  RATE_LIMIT_KEY_BURST: z.coerce.number().int().min(1).max(1_000_000).default(200),
  // Sign-in and sign-up per client address: one attempt every two seconds after a burst of ten.
  RATE_LIMIT_AUTH_RPS: z.coerce.number().positive().max(1000).default(0.5),
  RATE_LIMIT_AUTH_BURST: z.coerce.number().int().min(1).max(1000).default(10),
  // true only behind a reverse proxy that sets X-Forwarded-For, otherwise clients could spoof their address.
  TRUST_PROXY: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  // Seconds an API key stays in the Redis cache; revocation does not wait for it (tombstone).
  API_KEY_CACHE_TTL_SECONDS: z.coerce.number().int().min(1).max(3600).default(60),
  // Set to true when the API is served over HTTPS so browsers only send the session cookie on secure connections.
  COOKIE_SECURE: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});

export type Config = z.infer<typeof schema>;

/** Parses and validates the environment; throws one readable error listing every bad variable. */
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
