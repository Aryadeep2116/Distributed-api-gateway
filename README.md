# Distributed API Gateway with Rate Limiting

A Node.js API gateway I built to actually understand how rate limiting works
when you have more than one server running. Enforces token bucket + sliding
window limits backed by Redis, and load balances across a pool of backend
instances with round robin.

## Why I built this

The naive way to rate limit is just keeping a counter in memory on your
server. That works fine until you run more than one instance of your API,
at which point each instance has its own counter and a client can blow way
past your intended limit just by getting routed to different servers. I
wanted to actually build something that solves this properly instead of
just reading about it, so this pushes all the rate limit state into Redis
and uses Lua scripts to make the check-and-update atomic, so two gateway
instances can't race each other and both let a request through that
should've been blocked.

## How it's put together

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

## The two rate limiters

I implemented both because they catch different problems:

- **Token bucket** (`gateway/rateLimiters/tokenBucket.js`) - each client
  gets a bucket that refills at a steady rate. Lets through short bursts
  but caps the average rate over time.
- **Sliding window** (`gateway/rateLimiters/slidingWindow.js`) - uses a
  Redis sorted set per client, timestamps requests, trims anything outside
  the window. This catches the burst-at-the-boundary problem that a fixed
  window has (e.g. client sends max requests right at the end of one
  window and max again right at the start of the next, doubling their
  effective rate).

Both run on every request. Get blocked by either one and you get a 429.

## Load balancing

`gateway/loadBalancer.js` is just round robin, nothing clever. It also
tracks how many requests went to each backend so I could actually check
in the dashboard that traffic is spread evenly instead of assuming it.

## Running it locally

```bash
# redis
redis-server --daemonize yes

# deps
cd backend && npm install && cd ../gateway && npm install && cd ..

# 3 backend instances
PORT=4001 INSTANCE_ID=backend-1 node backend/server.js &
PORT=4002 INSTANCE_ID=backend-2 node backend/server.js &
PORT=4003 INSTANCE_ID=backend-3 node backend/server.js &

# gateway
node gateway/server.js

# open dashboard/index.html in a browser to watch live stats
```

## Or with Docker

```bash
docker-compose up --build
```

Spins up Redis, 3 backends, and the gateway on `:8080`.

## Proving it actually works

I didn't want to just trust that the code was correct, so I wrote a small
load test:

```bash
node load-test.js http://localhost:8080 100 20
```

Fires 100 concurrent requests (20 at a time) from one client key. With the
default config (bucket capacity 20, refill 5/sec), you should see roughly
20 allowed and 80 blocked with 429s.

Actual output from a run I did:

```
allowed (200): 20
blocked (429): 80
errors:        0
backend distribution: {
  'http://localhost:4001': 8,
  'http://localhost:4002': 8,
  'http://localhost:4003': 7
}
```

## Config

Everything's tunable via env vars, see `docker-compose.yml` for defaults:

| Variable       | What it does                          | Default |
|----------------|----------------------------------------|---------|
| `TB_CAPACITY`  | token bucket max capacity              | 20      |
| `TB_REFILL`    | tokens added back per second           | 5       |
| `SW_WINDOW_MS` | sliding window size (ms)               | 10000   |
| `SW_MAX`       | max requests allowed per window        | 30      |
| `BACKENDS`     | comma separated backend URLs           | 3 local instances |

## Dashboard

`dashboard/index.html` polls `/_gateway/stats` every second - shows total
requests, how many got blocked and by which limiter, and a live bar chart
of how traffic's split across the backend pool. Just open it in a browser,
change `GATEWAY_URL` at the top of the script if the gateway isn't on
localhost:8080.

## Things I'd add if I kept building this

- Currently the in-memory metrics (`totalRequests`, `allowed`, etc.) only
  live on whichever gateway instance is running - if you scale to multiple
  gateway instances the dashboard would only show one instance's numbers.
  Would need to push those into Redis too, same as the rate limit state.
- No auth on `/_gateway/stats` right now, that's obviously not something
  you'd want exposed publicly in a real deployment.
- Client identification is just an API key header or IP - fine for a demo,
  not something I'd trust for anything real without an actual auth layer.
