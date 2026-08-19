// sliding window limiter - second layer of defense alongside token bucket.
// token bucket alone lets you dump your whole burst right at the edge of
// a window boundary, so this catches that by actually looking at a
// rolling window instead of a fixed one. using a sorted set per client,
// score = timestamp, so we can trim anything outside the window and just
// count what's left.

const LUA_SLIDING_WINDOW = `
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
  constructor(redis, opts) {
    this.redis = redis;
    this.windowMs = opts.windowMs;
    this.maxRequests = opts.maxRequests;
    this.scriptSha = null;
  }

  async init() {
    this.scriptSha = await this.redis.script('LOAD', LUA_SLIDING_WINDOW);
  }

  async check(clientKey) {
    const key = `ratelimit:sw:${clientKey}`;
    const now = Date.now();
    // member has to be unique per request or ZADD will just overwrite
    // the score of an existing member instead of adding a new entry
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
