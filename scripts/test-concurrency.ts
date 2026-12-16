import assert from 'node:assert/strict';
import Redis from 'ioredis';
import { buildExpressApp, buildFastifyApp } from '../src/app.js';

async function fireBurst(
  baseUrl: string,
  userId: string,
  strategy: 'naive' | 'token-bucket',
  count: number
) {
  const startNs = process.hrtime.bigint();
  const requests = Array.from({ length: count }, () =>
    fetch(`${baseUrl}/api/v1/search`, {
      method: 'GET',
      headers: {
        'x-user-id': userId,
        'x-ratelimit-strategy': strategy,
      },
    })
  );
  const responses = await Promise.all(requests);
  const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;

  let allowed200 = 0;
  let rejected429 = 0;
  let other = 0;

  for (const res of responses) {
    if (res.status === 200) allowed200 += 1;
    else if (res.status === 429) rejected429 += 1;
    else other += 1;
  }

  return { allowed200, rejected429, other, elapsedMs };
}

async function runForFramework(framework: 'fastify' | 'express', adminRedis: Redis) {
  await adminRedis.flushdb();

  const overrides = {
    logLevel: 'error',
    rateLimit: {
      defaultCapacity: 5,
      defaultRefillRatePerMs: 0.00001,
      defaultWindowMs: 60_000,
    },
    redis: {
      host: process.env.REDIS_HOST ?? '127.0.0.1',
      port: Number(process.env.REDIS_PORT ?? 6379),
      commandTimeoutMs: 25,
      connectTimeoutMs: 2000,
    },
    circuitBreaker: {
      hardTimeoutMs: 25,
    },
  };

  const ctx =
    framework === 'express' ? await buildExpressApp(overrides) : await buildFastifyApp(overrides);

  const address = await ctx.listen(0, '127.0.0.1');

  try {
    // Warm up HTTP socket pool & JIT before firing burst
    await fetch(`${address}/api/v1/search`, {
      headers: { 'x-user-id': `warmup-tb-${framework}`, 'x-ratelimit-strategy': 'token-bucket' },
    });
    await fetch(`${address}/api/v1/search`, {
      headers: { 'x-user-id': `warmup-naive-${framework}`, 'x-ratelimit-strategy': 'naive' },
    });

    const naiveResult = await fireBurst(address, `race-naive-${framework}`, 'naive', 20);
    console.log(
      `[${framework.toUpperCase()}][Naive GET + INCR]       Allowed (200): ${naiveResult.allowed200}, Rejected (429): ${naiveResult.rejected429}, Other: ${naiveResult.other}, Burst time: ${naiveResult.elapsedMs.toFixed(2)}ms`
    );

    const tbResult = await fireBurst(address, `race-tb-${framework}`, 'token-bucket', 20);
    console.log(
      `[${framework.toUpperCase()}][Atomic Lua TokenBucket] Allowed (200): ${tbResult.allowed200}, Rejected (429): ${tbResult.rejected429}, Other: ${tbResult.other}, Burst time: ${tbResult.elapsedMs.toFixed(2)}ms`
    );

    assert.ok(
      naiveResult.allowed200 > 5,
      `[${framework}] Expected Naive GET+INCR race condition (>5 allowed), got ${naiveResult.allowed200}`
    );
    assert.equal(tbResult.other, 0);
    assert.equal(tbResult.allowed200, 5);
    assert.equal(tbResult.rejected429, 15);
  } finally {
    await ctx.close();
  }
}

async function main() {
  const adminRedis = new Redis({
    host: process.env.REDIS_HOST ?? '127.0.0.1',
    port: Number(process.env.REDIS_PORT ?? 6379),
  });

  try {
    console.log('\n=== Concurrency Race-Condition Test (20 parallel requests, capacity = 5) ===\n');
    const target = (process.env.FRAMEWORK ?? 'both').toLowerCase();
    if (target === 'fastify' || target === 'both') {
      await runForFramework('fastify', adminRedis);
    }
    if (target === 'express' || target === 'both') {
      await runForFramework('express', adminRedis);
    }
    console.log(
      '\nPASS: Race condition proven on Naive GET+INCR; Atomic Lua Token Bucket enforced strictly 5/20.\n'
    );
  } finally {
    await adminRedis.quit();
  }
}

main().catch((err) => {
  console.error('Concurrency test failed:', err);
  process.exit(1);
});
