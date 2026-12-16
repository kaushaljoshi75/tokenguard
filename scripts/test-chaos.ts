import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import Redis from 'ioredis';
import { buildExpressApp, buildFastifyApp } from '../src/app.js';

const REDIS_CONTAINER = process.env.REDIS_CONTAINER ?? 'drl-redis';

function dockerPause(container: string): void {
  execFileSync('docker', ['pause', container], { stdio: 'inherit' });
}

function dockerUnpause(container: string): void {
  execFileSync('docker', ['unpause', container], { stdio: 'inherit' });
}

async function timedFetch(url: string, headers: Record<string, string>) {
  const startNs = process.hrtime.bigint();
  const res = await fetch(url, { headers });
  const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
  return { res, elapsedMs };
}

async function runChaosForFramework(framework: 'fastify' | 'express', adminRedis: Redis) {
  await adminRedis.flushdb();

  const overrides = {
    logLevel: 'warn',
    redis: {
      host: process.env.REDIS_HOST ?? '127.0.0.1',
      port: Number(process.env.REDIS_PORT ?? 6379),
      commandTimeoutMs: 5,
      connectTimeoutMs: 2000,
    },
    circuitBreaker: {
      hardTimeoutMs: 5,
      failureThreshold: 3,
      resetTimeoutMs: 2500,
    },
  };

  const ctx =
    framework === 'express' ? await buildExpressApp(overrides) : await buildFastifyApp(overrides);

  const address = await ctx.listen(0, '127.0.0.1');
  let paused = false;

  try {
    console.log(`\n--- [${framework.toUpperCase()}] Chaos Outage Verification ---`);

    const healthySearch = await timedFetch(`${address}/api/v1/search`, { 'x-user-id': 'chaos-1' });
    const healthyOtp = await timedFetch(`${address}/api/v1/auth/otp`, { 'x-user-id': 'chaos-1' });
    assert.equal(healthySearch.res.status, 200);
    assert.equal(healthyOtp.res.status, 200);
    console.log('1. Healthy baseline: /api/v1/search=200, /api/v1/auth/otp=200');

    console.log(`2. Pausing Redis container "${REDIS_CONTAINER}"...`);
    dockerPause(REDIS_CONTAINER);
    paused = true;

    const r1 = await timedFetch(`${address}/api/v1/search`, { 'x-user-id': 'chaos-trip-1' });
    assert.equal(r1.res.status, 200);
    assert.equal(r1.res.headers.get('x-ratelimit-degraded'), 'timeout');
    const r1LimiterMs = Number(r1.res.headers.get('x-ratelimit-latency-ms'));
    assert.ok(
      r1LimiterMs >= 4 && r1LimiterMs < 15,
      `Expected ~5ms limiter timeout, got ${r1LimiterMs}ms`
    );

    const r2 = await timedFetch(`${address}/api/v1/auth/otp`, { 'x-user-id': 'chaos-trip-2' });
    assert.equal(r2.res.status, 503);
    assert.equal(r2.res.headers.get('x-ratelimit-degraded'), 'timeout');
    assert.ok(r2.res.headers.get('retry-after'));
    const r2LimiterMs = Number(r2.res.headers.get('x-ratelimit-latency-ms'));
    assert.ok(
      r2LimiterMs >= 4 && r2LimiterMs < 15,
      `Expected ~5ms limiter timeout, got ${r2LimiterMs}ms`
    );

    const r3 = await timedFetch(`${address}/api/v1/checkout`, { 'x-user-id': 'chaos-trip-3' });
    assert.equal(r3.res.status, 200);
    assert.equal(r3.res.headers.get('x-ratelimit-degraded'), 'timeout');
    const r3LimiterMs = Number(r3.res.headers.get('x-ratelimit-latency-ms'));

    const trippedMetrics = await (await fetch(`${address}/internal/metrics`)).json();
    console.log(
      `3. First 3 timeout requests tripped circuit breaker (state=${trippedMetrics.circuitBreaker.state}, limiter timeouts=${[r1LimiterMs, r2LimiterMs, r3LimiterMs].map((t) => t.toFixed(2) + 'ms').join(', ')})`
    );
    assert.equal(trippedMetrics.circuitBreaker.state, 'OPEN');

    const failOpenSearch = await timedFetch(`${address}/api/v1/search`, {
      'x-user-id': 'chaos-fo-1',
    });
    const failOpenCheckout = await timedFetch(`${address}/api/v1/checkout`, {
      'x-user-id': 'chaos-fo-2',
    });
    assert.equal(failOpenSearch.res.status, 200);
    assert.equal(failOpenCheckout.res.status, 200);
    assert.equal(failOpenSearch.res.headers.get('x-ratelimit-degraded'), 'circuit_open');
    assert.equal(failOpenCheckout.res.headers.get('x-ratelimit-degraded'), 'circuit_open');

    const failClosedOtp = await timedFetch(`${address}/api/v1/auth/otp`, {
      'x-user-id': 'chaos-fc-1',
    });
    const failClosedAi = await timedFetch(`${address}/api/v1/ai/inference`, {
      'x-user-id': 'chaos-fc-2',
    });
    assert.equal(failClosedOtp.res.status, 503);
    assert.equal(failClosedAi.res.status, 503);
    assert.ok(failClosedOtp.res.headers.get('retry-after'));
    assert.ok(failClosedAi.res.headers.get('retry-after'));

    console.log(
      `4. While OPEN -> Fail-Open (/search=${failOpenSearch.res.status} in ${failOpenSearch.elapsedMs.toFixed(2)}ms, /checkout=${failOpenCheckout.res.status} in ${failOpenCheckout.elapsedMs.toFixed(2)}ms)`
    );
    console.log(
      `5. While OPEN -> Fail-Closed (/auth/otp=${failClosedOtp.res.status} Retry-After=${failClosedOtp.res.headers.get('retry-after')} in ${failClosedOtp.elapsedMs.toFixed(2)}ms, /ai/inference=${failClosedAi.res.status} in ${failClosedAi.elapsedMs.toFixed(2)}ms)`
    );

    console.log(
      `6. Unpausing Redis container "${REDIS_CONTAINER}" and waiting for resetTimeoutMs...`
    );
    dockerUnpause(REDIS_CONTAINER);
    paused = false;

    await new Promise((r) => setTimeout(r, 2700));

    const recoveredOtp = await timedFetch(`${address}/api/v1/auth/otp`, {
      'x-user-id': 'chaos-recover',
    });
    assert.equal(recoveredOtp.res.status, 200);

    const recoveredMetrics = await (await fetch(`${address}/internal/metrics`)).json();
    assert.equal(recoveredMetrics.circuitBreaker.state, 'CLOSED');
    console.log(
      `7. Recovered! Circuit state=${recoveredMetrics.circuitBreaker.state}, /api/v1/auth/otp=${recoveredOtp.res.status}, failOpenBypasses=${recoveredMetrics.metrics.failOpenBypasses}, failClosedRejections=${recoveredMetrics.metrics.failClosedRejections}`
    );
  } finally {
    if (paused) {
      try {
        dockerUnpause(REDIS_CONTAINER);
      } catch {
        // best-effort cleanup
      }
    }
    await ctx.close();
  }
}

async function main() {
  const adminRedis = new Redis({
    host: process.env.REDIS_HOST ?? '127.0.0.1',
    port: Number(process.env.REDIS_PORT ?? 6379),
  });

  try {
    console.log(
      '\n=== Chaos / Redis Outage Test (docker pause -> 5ms timeout & circuit breaker) ==='
    );
    const target = (process.env.FRAMEWORK ?? 'both').toLowerCase();
    if (target === 'fastify' || target === 'both') {
      await runChaosForFramework('fastify', adminRedis);
    }
    if (target === 'express' || target === 'both') {
      await runChaosForFramework('express', adminRedis);
    }
    console.log(
      '\nPASS: Chaos outage test verified 5ms timeout bound, Fail-Open 200s, Fail-Closed 503s, and recovery.\n'
    );
  } finally {
    adminRedis.disconnect(false);
  }
}

main().catch((err) => {
  console.error('Chaos test failed:', err);
  process.exit(1);
});
