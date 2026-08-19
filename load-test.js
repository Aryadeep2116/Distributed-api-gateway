// quick script to hammer the gateway and see if the rate limiter
// actually holds up under concurrent load instead of just trusting
// the code. run like:
//   node load-test.js http://localhost:8080 100 20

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
  console.log(`firing ${NUM_REQUESTS} requests at ${GATEWAY_URL} (concurrency=${CONCURRENCY})`);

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

  // fire off N workers that all pull from the same queue, roughly
  // simulates concurrent traffic instead of one request at a time
  const workers = Array.from({ length: CONCURRENCY }, worker);
  await Promise.all(workers);

  const allowed = results.filter((r) => r.status === 200).length;
  const blocked = results.filter((r) => r.status === 429).length;
  const errors = results.filter((r) => r.status !== 200 && r.status !== 429).length;

  console.log('---');
  console.log(`allowed (200): ${allowed}`);
  console.log(`blocked (429): ${blocked}`);
  console.log(`errors:        ${errors}`);

  const statsRes = await fetch(GATEWAY_URL + '/_gateway/stats');
  const stats = await statsRes.json();
  console.log('backend distribution:', stats.backendDistribution);
}

main();
