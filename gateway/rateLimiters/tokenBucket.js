/**
 * Distributed Token Bucket Rate Limiter
 * -------------------------------------
 * Implemented as an atomic Redis Lua script so that concurrent gateway
 * instances never race on read-modify-write of the same bucket. Each
 * client key (e.g. API key or IP) gets its own bucket that refills at a
 * constant rate up to a capacity, and every request consumes 1 token.
 */

const LUA_TOKEN_BUCKET = `
-- KEYS[1] = bucket key
-- ARGV[1] = capacity
-- ARGV[2] = refill_rate_per_sec
-- ARGV[3] = now (ms)
-- ARGV[4] = requested tokens

local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refill_rate = tonumber(ARGV[2])
local now = tonumber(ARGV[3])
local requested = tonumber(ARGV[4])

local bucket = redis.call('HMGET', key, 'tokens', 'timestamp')
local tokens = tonumber(bucket[1])
local timestamp = tonumber(bucket[2])

if tokens == nil then
  tokens = capacity
  timestamp = now
end

-- Refill based on elapsed time since last check
local elapsed = math.max(0, now - timestamp) / 1000
local refill = elapsed * refill_rate
tokens = math.min(capacity, tokens + refill)

local allowed = 0
if tokens >= requested then
  tokens = tokens - requested
  allowed = 1
end

redis.call('HMSET', key, 'tokens', tokens, 'timestamp', now)
redis.call('EXPIRE', key, 3600)

return { allowed, tokens, capacity }
`;

class TokenBucketLimiter {
  /**
   * @param {import('ioredis')} redis
   * @param {{capacity:number, refillRatePerSec:number}} opts
   */
  constructor(redis, opts) {
    this.redis = redis;
    this.capacity = opts.capacity;
    this.refillRatePerSec = opts.refillRatePerSec;
    this.scriptSha = null;
  }

  async init() {
    this.scriptSha = await this.redis.script('LOAD', LUA_TOKEN_BUCKET);
  }

  /**
   * @param {string} clientKey
   * @returns {Promise<{allowed:boolean, remaining:number, capacity:number}>}
   */
  async consume(clientKey) {
    const key = `ratelimit:tb:${clientKey}`;
    const now = Date.now();
    const result = await this.redis.evalsha(
      this.scriptSha,
      1,
      key,
      this.capacity,
      this.refillRatePerSec,
      now,
      1
    );
    const [allowed, remaining, capacity] = result;
    return { allowed: allowed === 1, remaining: Number(remaining), capacity: Number(capacity) };
  }
}

module.exports = { TokenBucketLimiter };
