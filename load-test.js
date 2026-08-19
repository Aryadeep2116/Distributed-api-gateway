/**
 * Simple concurrent load test:
 * - Fires N requests as fast as possible from a single "client" key
 * - Prints how many were allowed vs. blocked (429), proving the
 *   distributed limiter holds even under bursty concurrent traffic
 *
 * Usage: node load-test.js [gatewayUrl] [numRequests] [concurrency]
 */

const GATEWAY_URL = process.argv[2] || 'http://localhost:8080';
const NUM_REQUESTS = Number(process.argv[3] || 100);
const CONCURRENCY = Number(process.argv[4] || 20);

async function fireOne(i) {
  const res = await fetch(GATEWAY_URL + '/', {
    headers: { 'x-api-key': 'load-test-client' },
  });
  return { i, status: res.status };
}

async function main() {
  console.log(`Firing ${NUM_REQUESTS} requests at ${GATEWAY_URL} (concurrency=${CONCURRENCY})`);

  const results = [];
  let cursor = 0;

  async function worker() {
    while (cursor < NUM_REQUESTS) {
      const i = cursor++;
      try {
        results.push(await fireOne(i));
      } catch (e) {
        results.push({ i, status: 'ERR' });
      }
    }
  }

  const workers = Array.from({ length: CONCURRENCY }, worker);
  await Promise.all(workers);

  const allowed = results.filter((r) => r.status === 200).length;
  const blocked = results.filter((r) => r.status === 429).length;
  const errors = results.filter((r) => r.status !== 200 && r.status !== 429).length;

  console.log('--- Results ---');
  console.log(`Allowed (200): ${allowed}`);
  console.log(`Blocked (429): ${blocked}`);
  console.log(`Errors:        ${errors}`);

  const statsRes = await fetch(GATEWAY_URL + '/_gateway/stats');
  const stats = await statsRes.json();
  console.log('--- Backend distribution ---');
  console.log(stats.backendDistribution);
}

main();
