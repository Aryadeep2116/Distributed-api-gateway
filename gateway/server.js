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

// these are just defaults for local testing, override via env in prod
const TOKEN_BUCKET_CAPACITY = Number(process.env.TB_CAPACITY || 20);
const TOKEN_BUCKET_REFILL_PER_SEC = Number(process.env.TB_REFILL || 5);
const SLIDING_WINDOW_MS = Number(process.env.SW_WINDOW_MS || 10_000);
const SLIDING_WINDOW_MAX = Number(process.env.SW_MAX || 30);

// last line of defense - log and keep running instead of taking the whole
// gateway down over something that should've been caught locally
process.on('unhandledRejection', (err) => {
  console.error('unhandled rejection:', err);
});
process.on('uncaughtException', (err) => {
  console.error('uncaught exception:', err);
});

async function main() {
  const redis = new Redis(REDIS_URL, {
    maxRetriesPerRequest: 3,
    retryStrategy(times) {
      // backoff, cap at 5s between retries so we don't hammer redis
      return Math.min(times * 200, 5000);
    },
  });

  // ioredis emits 'error' on connection issues - if nothing's listening for
  // it, node treats it as an unhandled error and kills the whole process.
  // that was actually crashing the gateway on render whenever redis blipped.
  redis.on('error', (err) => {
    console.error('redis connection error:', err.message);
  });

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

  // just tracking these in memory for the dashboard, not persisted anywhere.
  // good enough for a single gateway instance / demo purposes
  const metrics = {
    totalRequests: 0,
    allowed: 0,
    blockedTokenBucket: 0,
    blockedSlidingWindow: 0,
    startedAt: Date.now(),
  };

  const app = express();
  app.use(cors());

  app.use(async (req, res, next) => {
    metrics.totalRequests += 1;

    // in a real setup this would come from an auth layer / API key lookup,
    // for now just using the header or falling back to IP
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
      console.error('rate limiter blew up:', err);
      // if redis is having a bad day, let the request through rather than
      // taking down the whole api. losing rate limiting temporarily beats
      // an outage.
      next();
    }
  });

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

  // everything else gets proxied to whichever backend is next in line
  app.use(
      '/',
      createProxyMiddleware({
        router: () => balancer.next(),
        changeOrigin: true,
        logLevel: 'warn',
      })
  );

  app.listen(PORT, () => {
    console.log(`gateway up on :${PORT}`);
    console.log(`backends: ${BACKENDS.join(', ')}`);
    console.log(`token bucket -> capacity ${TOKEN_BUCKET_CAPACITY}, refill ${TOKEN_BUCKET_REFILL_PER_SEC}/s`);
    console.log(`sliding window -> ${SLIDING_WINDOW_MAX} reqs per ${SLIDING_WINDOW_MS}ms`);
  });
}

main().catch((err) => {
  console.error('gateway failed to start:', err);
  process.exit(1);
});