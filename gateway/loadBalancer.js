/**
 * Round-robin load balancer across N backend instances.
 * Tracks per-backend request counts so the dashboard can verify
 * traffic is actually distributed evenly (not just claimed to be).
 */
class RoundRobinBalancer {
  constructor(backends) {
    this.backends = backends; // e.g. ['http://localhost:4001', ...]
    this.index = 0;
    this.stats = Object.fromEntries(backends.map((b) => [b, 0]));
  }

  next() {
    const backend = this.backends[this.index];
    this.index = (this.index + 1) % this.backends.length;
    this.stats[backend] += 1;
    return backend;
  }

  getStats() {
    return { ...this.stats };
  }
}

module.exports = { RoundRobinBalancer };
