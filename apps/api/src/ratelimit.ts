import type { Redis } from 'ioredis';

/**
 * Token bucket in Redis, one hash per bucket key. The whole refill-and-take step is one Lua script, so it is atomic
 * across any number of API instances, and it reads the clock from Redis (TIME) so instances with skewed clocks agree.
 * KEYS[1] bucket; ARGV: capacity (burst), refill rate in tokens per second.
 * Returns {allowed (1/0), tokens left, milliseconds until one token is available}.
 */
export const TOKEN_BUCKET_LUA = `
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local capacity = tonumber(ARGV[1])
local rate = tonumber(ARGV[2])
local state = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(state[1])
local ts = tonumber(state[2])
if tokens == nil then
  tokens = capacity
  ts = now
end
tokens = math.min(capacity, tokens + math.max(0, now - ts) * rate / 1000)
local allowed = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
end
redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'ts', tostring(now))
-- A full bucket is the default state, so the key can expire once it would have refilled completely.
redis.call('PEXPIRE', KEYS[1], math.ceil(capacity / rate * 1000) + 1000)
local retry = 0
if allowed == 0 then
  retry = math.ceil((1 - tokens) * 1000 / rate)
end
return {allowed, math.floor(tokens), retry}
`;

export interface BucketLimit {
  /** Maximum burst: the bucket holds this many tokens. */
  burst: number;
  /** Sustained requests per second. */
  perSecond: number;
}

export interface Decision {
  allowed: boolean;
  remaining: number;
  retryAfterMs: number;
}

export interface RateLimiter {
  consume(bucket: string, limit: BucketLimit): Promise<Decision>;
}

interface RedisWithScript extends Redis {
  tokenBucket(key: string, capacity: number, rate: number): Promise<[number, number, number]>;
}

/**
 * Redis-backed limiter. When Redis is unreachable it fails OPEN (allows the request) and calls `onError`:
 * a cache outage must not become an API outage. The price is that limits are not enforced meanwhile.
 */
export class RedisRateLimiter implements RateLimiter {
  private readonly redis: RedisWithScript;

  constructor(
    redis: Redis,
    private readonly onError: (err: unknown) => void = () => undefined,
  ) {
    redis.defineCommand('tokenBucket', { numberOfKeys: 1, lua: TOKEN_BUCKET_LUA });
    this.redis = redis as RedisWithScript;
  }

  async consume(bucket: string, limit: BucketLimit): Promise<Decision> {
    try {
      const [allowed, remaining, retryAfterMs] = await this.redis.tokenBucket(
        `rl:${bucket}`,
        limit.burst,
        limit.perSecond,
      );
      return { allowed: allowed === 1, remaining, retryAfterMs };
    } catch (err) {
      this.onError(err);
      return { allowed: true, remaining: limit.burst, retryAfterMs: 0 };
    }
  }
}
