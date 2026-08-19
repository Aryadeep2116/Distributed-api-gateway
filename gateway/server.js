const express = require('express');
const cors = require('cors');
const Redis = require('ioredis');
const { createProxyMiddleware } = require('http-proxy-middleware');

const { TokenBucketLimiter } = require('./rateLimiters/tokenBucket');
const { SlidingWindowLimiter } = require('./rateLimiters/slidingWindow');
const { RoundRobinBalancer } = require('./loadBalancer');

const PORT = process.env.GATEWAY_PORT || 8080;
const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';

const BACKENDS = (process.env.BACKENDS || 'http://localhost:4001,http://localhost:4002,http://localhost:4003')
  .split(',')
  .map((s) => s.trim());

// Rate limit config (tunable via env for load testing)
const TOKEN_BUCKET_CAPACITY = Number(process.env.TB_CAPACITY || 20);
const TOKEN_BUCKET_REFILL_PER_SEC = Number(process.env.TB_REFILL || 5);
const SLIDING_WINDOW_MS = Number(process.env.SW_WINDOW_MS || 10_000);
const SLIDING_WINDOW_MAX = Number(process.env.SW_MAX || 30);

async function main() {
  const redis = new Redis(REDIS_URL);

  const tokenBucket = new TokenBucketLimiter(redis, {
    capacity: TOKEN_BUCKET_CAPACITY,
    refillRatePerSec: TOKEN_BUCKET_REFILL_PER_SEC,
  });
  const slidingWindow = new SlidingWindowLimiter(redis, {
    windowMs: SLIDING_WINDOW_MS,
    maxRequests: SLIDING_WINDOW_MAX,
  });
  await tokenBucket.init();
  await slidingWindow.init();

  const balancer = new RoundRobinBalancer(BACKENDS);

  // In-memory counters for the live dashboard (per-gateway-instance;
  // real deployments would also push these into Redis/metrics store)
  const metrics = {
    totalRequests: 0,
    allowed: 0,
    blockedTokenBucket: 0,
    blockedSlidingWindow: 0,
    startedAt: Date.now(),
  };

  const app = express();
  app.use(cors());

  // ---- Rate limiting middleware ----
  app.use(async (req, res, next) => {
    metrics.totalRequests += 1;

    // Client identity: API key header, falling back to IP.
    const clientKey = req.headers['x-api-key'] || req.ip || 'anonymous';

    try {
      const [tbResult, swResult] = await Promise.all([
        tokenBucket.consume(clientKey),
        slidingWindow.check(clientKey),
      ]);

      res.set('X-RateLimit-TokenBucket-Remaining', tbResult.remaining.toFixed(2));
      res.set('X-RateLimit-TokenBucket-Capacity', String(tbResult.capacity));
      res.set('X-RateLimit-SlidingWindow-Count', String(swResult.count));
      res.set('X-RateLimit-SlidingWindow-Max', String(swResult.max));

      if (!tbResult.allowed) {
        metrics.blockedTokenBucket += 1;
        return res.status(429).json({
          error: 'Rate limit exceeded (token bucket)',
          retryAfterMs: Math.ceil(1000 / TOKEN_BUCKET_REFILL_PER_SEC),
        });
      }

      if (!swResult.allowed) {
        metrics.blockedSlidingWindow += 1;
        return res.status(429).json({
          error: 'Rate limit exceeded (sliding window)',
          windowMs: SLIDING_WINDOW_MS,
        });
      }

      metrics.allowed += 1;
      next();
    } catch (err) {
      console.error('Rate limiter error:', err);
      // Fail open on infra errors so Redis hiccups don't take down the API
      next();
    }
  });

  // ---- Dashboard/metrics endpoint (not proxied) ----
  app.get('/_gateway/stats', (req, res) => {
    res.json({
      uptimeMs: Date.now() - metrics.startedAt,
      totalRequests: metrics.totalRequests,
      allowed: metrics.allowed,
      blockedTokenBucket: metrics.blockedTokenBucket,
      blockedSlidingWindow: metrics.blockedSlidingWindow,
      backendDistribution: balancer.getStats(),
      config: {
        tokenBucket: { capacity: TOKEN_BUCKET_CAPACITY, refillPerSec: TOKEN_BUCKET_REFILL_PER_SEC },
        slidingWindow: { windowMs: SLIDING_WINDOW_MS, maxRequests: SLIDING_WINDOW_MAX },
        backends: BACKENDS,
      },
    });
  });

  app.get('/_gateway/health', (req, res) => res.json({ status: 'ok' }));

  // ---- Reverse proxy to backend pool (round-robin) ----
  app.use(
    '/',
    createProxyMiddleware({
      router: () => balancer.next(),
      changeOrigin: true,
      logLevel: 'warn',
    })
  );

  app.listen(PORT, () => {
    console.log(`Gateway listening on :${PORT}`);
    console.log(`Backends: ${BACKENDS.join(', ')}`);
    console.log(
      `Token bucket: capacity=${TOKEN_BUCKET_CAPACITY} refill=${TOKEN_BUCKET_REFILL_PER_SEC}/s`
    );
    console.log(
      `Sliding window: max=${SLIDING_WINDOW_MAX} per ${SLIDING_WINDOW_MS}ms`
    );
  });
}

main().catch((err) => {
  console.error('Fatal error starting gateway:', err);
  process.exit(1);
});
