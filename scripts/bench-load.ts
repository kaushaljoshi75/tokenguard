import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import autocannon from 'autocannon';
import Redis from 'ioredis';

const GATEWAY_PORT = Number(process.env.BENCH_PORT ?? 3099);
const EXTERNAL_URL = process.env.GATEWAY_URL;
const GATEWAY_URL = EXTERNAL_URL ?? `http://127.0.0.1:${GATEWAY_PORT}`;

function runAutocannon(opts: autocannon.Options): Promise<autocannon.Result> {
  return new Promise((resolve, reject) => {
    const instance = autocannon(opts, (err, result) => {
      if (err) reject(err);
      else resolve(result);
    });
    instance.on('error', reject);
  });
}

async function waitForHealth(url: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${url}/health`);
      if (res.ok) return;
    } catch {
      // retry until server binds
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Gateway at ${url} did not become healthy within ${timeoutMs}ms`);
}

async function main() {
  const adminRedis = new Redis({
    host: process.env.REDIS_HOST ?? '127.0.0.1',
    port: Number(process.env.REDIS_PORT ?? 6379),
  });
  await adminRedis.flushdb();

  let serverProc: ChildProcess | null = null;
  let serverStderr = '';

  if (!EXTERNAL_URL) {
    serverProc = spawn(process.execPath, [path.resolve(__dirname, '../dist/server.js')], {
      env: {
        ...process.env,
        SERVICE: process.env.SERVICE ?? 'fastify',
        PORT: String(GATEWAY_PORT),
        HOST: '127.0.0.1',
        LOG_LEVEL: 'silent',
        RATE_LIMIT_CAPACITY: '1000000',
        RATE_LIMIT_WINDOW_MS: '60000',
        RATE_LIMIT_REFILL_PER_MS: '100',
        REDIS_COMMAND_TIMEOUT_MS: '5',
        CIRCUIT_HARD_TIMEOUT_MS: '5',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    serverProc.stderr?.on('data', (chunk) => {
      serverStderr += chunk.toString();
    });
  }

  try {
    await waitForHealth(GATEWAY_URL);

    console.log(`\n=== Throughput & Latency Benchmark (autocannon -> ${GATEWAY_URL}) ===\n`);

    const randomizedRequests = Array.from({ length: 50_000 }, (_, idx) => ({
      method: 'GET' as const,
      path: '/api/v1/search',
      headers: {
        'x-user-id': `bench-user-${idx}`,
        'x-ratelimit-strategy': 'token-bucket',
      },
    }));

    const connections = Number(process.env.BENCH_CONNECTIONS ?? (EXTERNAL_URL ? 8 : 4));
    const rawRps = process.env.BENCH_RPS !== undefined ? Number(process.env.BENCH_RPS) : 0;
    const overallRate = rawRps > 0 ? rawRps : undefined;
    const amount = process.env.BENCH_AMOUNT ? Number(process.env.BENCH_AMOUNT) : undefined;
    const duration = amount ? undefined : Number(process.env.BENCH_DURATION ?? 10);

    // Warm up JIT, Fastify router, and Redis TCP socket
    await runAutocannon({
      url: GATEWAY_URL,
      connections,
      duration: 2,
      ...(overallRate ? { overallRate } : {}),
      requests: randomizedRequests,
    });

    await fetch(`${GATEWAY_URL}/internal/metrics/reset`, { method: 'POST' });

    // Sustained load test (duration or fixed total request count e.g. 1,000,000)
    const result = await runAutocannon({
      url: GATEWAY_URL,
      connections,
      pipelining: 1,
      ...(amount ? { amount } : { duration }),
      ...(overallRate ? { overallRate } : {}),
      requests: randomizedRequests,
    });

    const metrics = await (await fetch(`${GATEWAY_URL}/internal/metrics`)).json();

    console.log('--- HTTP Load Results (autocannon) ---');
    console.log(`Total Requests:   ${result.requests.total.toLocaleString()}`);
    console.log(`Avg RPS:          ${result.requests.average.toFixed(1)} req/s`);
    console.log(`2xx Responses:    ${result['2xx'].toLocaleString()}`);
    console.log(`Non-2xx:          ${result.non2xx.toLocaleString()}`);
    console.log(
      `HTTP Latency:     p50=${result.latency.p50}ms, p90=${result.latency.p90}ms, p99=${result.latency.p99}ms`
    );

    console.log('\n--- Internal Rate-Limiter Execution Latency ---');
    console.log(`Samples:          ${metrics.latency.count.toLocaleString()}`);
    console.log(`Mean:             ${metrics.latency.meanMs} ms`);
    console.log(`p50:              ${metrics.latency.p50Ms} ms`);
    console.log(`p95:              ${metrics.latency.p95Ms} ms`);
    console.log(`p99:              ${metrics.latency.p99Ms} ms`);
    console.log(`Max:              ${metrics.latency.maxMs} ms`);
    console.log(`Redis RTT / req:  ${metrics.avgRedisRoundTripsPerRequest}`);
    console.log(`Circuit State:    ${metrics.circuitBreaker.state}`);
    console.log(`Fail-Open Bypass: ${metrics.metrics.failOpenBypasses}`);

    const bypassRate =
      metrics.metrics.totalRequests > 0
        ? metrics.metrics.failOpenBypasses / metrics.metrics.totalRequests
        : 0;

    assert.equal(result.non2xx, 0, `Expected 0 non-2xx responses, got ${result.non2xx}`);
    assert.equal(
      metrics.circuitBreaker.state,
      'CLOSED',
      `Expected circuit breaker to remain CLOSED under steady-state load, got ${metrics.circuitBreaker.state}`
    );
    assert.ok(
      bypassRate < 0.001,
      `Expected <0.1% 5ms timeout outliers during steady-state load, got ${(bypassRate * 100).toFixed(4)}% (${metrics.metrics.failOpenBypasses}/${metrics.metrics.totalRequests})`
    );
    assert.ok(
      metrics.avgRedisRoundTripsPerRequest >= 0.999 &&
        metrics.avgRedisRoundTripsPerRequest <= 1.001,
      `Expected ~1 Redis round-trip per request, got ${metrics.avgRedisRoundTripsPerRequest}`
    );
    assert.ok(
      metrics.latency.p99Ms < 2.0,
      `Expected internal rate-limiter p99 latency < 2ms, got ${metrics.latency.p99Ms}ms`
    );

    console.log(
      '\nPASS: Sustained high-RPS achieved <2ms p99 limiter overhead and 1 Redis round-trip/request.\n'
    );
  } catch (err) {
    if (serverStderr) {
      console.error('Gateway stderr:', serverStderr);
    }
    throw err;
  } finally {
    if (serverProc) {
      serverProc.kill('SIGTERM');
    }
    await adminRedis.quit();
  }
}

main().catch((err) => {
  console.error('Load benchmark failed:', err);
  process.exit(1);
});
