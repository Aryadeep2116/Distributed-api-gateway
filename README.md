# Distributed API Gateway with Rate Limiting

A Node.js API gateway that enforces **token bucket** and **sliding window**
rate limiting across multiple concurrent gateway instances, backed by Redis
for shared, race-free state, with round-robin load balancing across a pool
of backend services.

## Why this exists

Rate limiting in-memory (a simple counter in each server process) breaks the
moment you run more than one instance of your API gateway — each instance
has its own counter, so a client can get 3x the intended limit just by
hitting different instances. This project solves that by pushing all rate
limit state into Redis and using **atomic Lua scripts** so concurrent
gateway instances never race on read-modify-write.

## Architecture

```
                    ┌──────────────┐
   clients ───────► │   Gateway    │
                    │ (rate limit  │───► Redis (token bucket +
                    │  + LB logic) │      sliding window state)
                    └──────┬───────┘
                           │ round robin
              ┌────────────┼────────────┐
              ▼            ▼            ▼
          backend-1     backend-2    backend-3
```

## Rate limiting algorithms

- **Token Bucket** (`gateway/rateLimiters/tokenBucket.js`) — each client key
  gets a bucket that refills at a constant rate up to a capacity. Good for
  allowing short bursts while enforcing a steady average rate.
- **Sliding Window** (`gateway/rateLimiters/slidingWindow.js`) — uses a Redis
  sorted set per client; every request is timestamped, old entries are
  trimmed, and requests are only admitted if the count in the trailing
  window is under the limit. Avoids the fixed-window boundary burst problem.

Both run on every request; a client is blocked with `429` if either limiter
rejects it.

## Load balancing

`gateway/loadBalancer.js` implements simple round-robin across the backend
pool and tracks per-backend request counts, exposed via `/_gateway/stats`
so you can verify traffic is actually distributed evenly — not just
theoretically balanced.

## Running locally (no Docker)

```bash
# 1. Start Redis
redis-server --daemonize yes

# 2. Install deps
cd backend && npm install && cd ../gateway && npm install && cd ..

# 3. Start 3 backend instances
PORT=4001 INSTANCE_ID=backend-1 node backend/server.js &
PORT=4002 INSTANCE_ID=backend-2 node backend/server.js &
PORT=4003 INSTANCE_ID=backend-3 node backend/server.js &

# 4. Start the gateway
node gateway/server.js

# 5. Open dashboard/index.html in a browser (or serve it) to watch live stats
```

## Running with Docker Compose

```bash
docker-compose up --build
```

This starts Redis, 3 backend instances, and the gateway (on `:8080`).

## Proving it works: load test

```bash
node load-test.js http://localhost:8080 100 20
```

Fires 100 concurrent requests (concurrency 20) from a single client key.
With the default config (token bucket capacity 20, refill 5/sec), you should
see roughly 20 requests allowed and 80 blocked with `429` — proving the
limiter holds under real concurrent load, not just in theory.

Example real output from a test run:

```
Allowed (200): 20
Blocked (429): 80
Errors:        0
--- Backend distribution ---
{
  'http://localhost:4001': 8,
  'http://localhost:4002': 8,
  'http://localhost:4003': 7
}
```

## Configuration

All tunable via environment variables (see `docker-compose.yml`):

| Variable       | Meaning                              | Default |
|----------------|---------------------------------------|---------|
| `TB_CAPACITY`  | Token bucket max capacity             | 20      |
| `TB_REFILL`    | Tokens refilled per second            | 5       |
| `SW_WINDOW_MS` | Sliding window size (ms)              | 10000   |
| `SW_MAX`       | Max requests per sliding window       | 30      |
| `BACKENDS`     | Comma-separated backend URLs          | 3 local instances |

## Dashboard

`dashboard/index.html` polls `/_gateway/stats` every second and renders:
- total/allowed/blocked request counts
- live traffic distribution across backend instances

Open it directly in a browser (update `GATEWAY_URL` if the gateway isn't on
`localhost:8080`).
