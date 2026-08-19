// dead simple round-robin across backend instances. nothing fancy,
// just cycles through the list. keeping counts per backend so I can
// actually check in the dashboard that traffic is spread out evenly
// and not just assume it works.

class RoundRobinBalancer {
  constructor(backends) {
    this.backends = backends;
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
