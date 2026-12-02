import type { FastifyInstance } from 'fastify';
import { sendProblem } from './errors.js';
import type { BucketLimit, RateLimiter } from './ratelimit.js';
import { parseApiKey } from './security/tokens.js';

export interface RateLimitOptions {
  limiter: RateLimiter;
  /** Per client address; every request counts. */
  ip: BucketLimit;
  /** Per API key prefix; only requests that carry a well-formed key. */
  key: BucketLimit;
  /** Per client address, only for sign-in and sign-up (slows password guessing). */
  auth: BucketLimit;
}

const EXEMPT = new Set(['/healthz', '/openapi.json']);
const AUTH_PATHS = new Set(['/v1/auth/login', '/v1/auth/signup']);

/** The key bucket is keyed by prefix before the key is verified, so garbage keys cannot fill buckets of real ones. */
function keyPrefixOf(header: string | undefined): string | undefined {
  const [scheme, token] = (header ?? '').split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !token) return undefined;
  return parseApiKey(token)?.prefix;
}

/**
 * Global onRequest hook: runs before authentication and body parsing, so a flood is turned away cheaply.
 * Every applicable bucket is consumed (IP first); the first refusal answers 429 with Retry-After.
 */
export function registerRateLimits(app: FastifyInstance, options: RateLimitOptions): void {
  app.addHook('onRequest', async (req, reply) => {
    const path = req.url.split('?')[0] ?? req.url;
    if (EXEMPT.has(path)) return;

    const buckets: Array<{ name: string; limit: BucketLimit; scope: string }> = [
      { name: `ip:${req.ip}`, limit: options.ip, scope: 'client address' },
    ];
    if (req.method === 'POST' && AUTH_PATHS.has(path)) {
      buckets.push({ name: `auth:${req.ip}`, limit: options.auth, scope: 'sign-in attempts' });
    }
    const prefix = keyPrefixOf(req.headers.authorization);
    if (prefix) buckets.push({ name: `key:${prefix}`, limit: options.key, scope: 'API key' });

    for (const b of buckets) {
      const decision = await options.limiter.consume(b.name, b.limit);
      if (!decision.allowed) {
        const retryAfter = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
        reply.header('retry-after', String(retryAfter));
        reply.header('ratelimit-limit', String(b.limit.burst));
        reply.header('ratelimit-remaining', '0');
        return sendProblem(req, reply, {
          type: 'urn:hookflow:problem:rate-limited',
          title: 'Too many requests',
          status: 429,
          detail: `Rate limit exceeded for this ${b.scope}; retry in ${retryAfter} s`,
        });
      }
    }
  });
}
