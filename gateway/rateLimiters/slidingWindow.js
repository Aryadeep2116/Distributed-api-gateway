/**
 * Distributed Sliding Window Rate Limiter
 * ----------------------------------------
 * Uses a Redis sorted set per client where each request is stored with
 * its timestamp as score. On every request we atomically (Lua) trim
 * entries older than the window, count what remains, and admit the
 * request only if under the limit. This avoids the burst-at-boundary
 * problem of fixed windows while staying accurate across gateway
 * instances since Redis is the single source of truth.
 */

const LUA_SLIDING_WINDOW = `
-- KEYS[1] = window key (sorted set)
-- ARGV[1] = now (ms)
-- ARGV[2] = window_size_ms
-- ARGV[3] = max_requests
-- ARGV[4] = unique member id for this request

local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local max_requests = tonumber(ARGV[3])
local member = ARGV[4]

local window_start = now - window

redis.call('ZREMRANGEBYSCORE', key, 0, window_start)
local count = redis.call('ZCARD', key)

local allowed = 0
if count < max_requests then
  redis.call('ZADD', key, now, member)
  allowed = 1
  count = count + 1
end

redis.call('EXPIRE', key, math.ceil(window / 1000) + 1)

return { allowed, count, max_requests }
`;

class SlidingWindowLimiter {
  /**
   * @param {import('ioredis')} redis
   * @param {{windowMs:number, maxRequests:number}} opts
   */
  constructor(redis, opts) {
    this.redis = redis;
    this.windowMs = opts.windowMs;
    this.maxRequests = opts.maxRequests;
    this.scriptSha = null;
  }

  async init() {
    this.scriptSha = await this.redis.script('LOAD', LUA_SLIDING_WINDOW);
  }

  /**
   * @param {string} clientKey
   * @returns {Promise<{allowed:boolean, count:number, max:number}>}
   */
  async check(clientKey) {
    const key = `ratelimit:sw:${clientKey}`;
    const now = Date.now();
    const member = `${now}-${Math.random().toString(36).slice(2, 8)}`;
    const result = await this.redis.evalsha(
      this.scriptSha,
      1,
      key,
      now,
      this.windowMs,
      this.maxRequests,
      member
    );
    const [allowed, count, max] = result;
    return { allowed: allowed === 1, count: Number(count), max: Number(max) };
  }
}

module.exports = { SlidingWindowLimiter };
