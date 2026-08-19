// token bucket limiter, backed by redis so it actually works across
// multiple gateway instances instead of each one having its own counter.
// the whole check+refill+consume thing happens in one lua script because
// otherwise you get race conditions between the read and the write when
// two requests hit at basically the same time.

const LUA_TOKEN_BUCKET = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refill_rate = tonumber(ARGV[2])
local now = tonumber(ARGV[3])
local requested = tonumber(ARGV[4])

local bucket = redis.call('HMGET', key, 'tokens', 'timestamp')
local tokens = tonumber(bucket[1])
local timestamp = tonumber(bucket[2])

if tokens == nil then
  -- first time we've seen this client, give them a full bucket
  tokens = capacity
  timestamp = now
end

local elapsed = math.max(0, now - timestamp) / 1000
local refill = elapsed * refill_rate
tokens = math.min(capacity, tokens + refill)

local allowed = 0
if tokens >= requested then
  tokens = tokens - requested
  allowed = 1
end

redis.call('HMSET', key, 'tokens', tokens, 'timestamp', now)
redis.call('EXPIRE', key, 3600) -- don't let stale buckets sit in redis forever

return { allowed, tokens, capacity }
`;

class TokenBucketLimiter {
  constructor(redis, opts) {
    this.redis = redis;
    this.capacity = opts.capacity;
    this.refillRatePerSec = opts.refillRatePerSec;
    this.scriptSha = null;
  }

  async init() {
    // load once at startup, evalsha is way cheaper than eval on every req
    this.scriptSha = await this.redis.script('LOAD', LUA_TOKEN_BUCKET);
  }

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
