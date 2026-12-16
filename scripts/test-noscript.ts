import assert from 'node:assert/strict';
import Redis from 'ioredis';
import { buildExpressApp, buildFastifyApp } from '../src/app.js';

async function runForFramework(framework: 'fastify' | 'express', adminRedis: Redis) {
  await adminRedis.flushdb();

  const overrides = {
    logLevel: 'error',
    rateLimit: {
      defaultCapacity: 100,
      defaultRefillRatePerMs: 0.01,
      defaultWindowMs: 10_000,
    },
  };

  const ctx =
    framework === 'express' ? await buildExpressApp(overrides) : await buildFastifyApp(overrides);

  const address = await ctx.listen(0, '127.0.0.1');

  try {
    for (let i = 0; i < 5; i += 1) {
      const res = await fetch(`${address}/api/v1/search`, {
        headers: { 'x-user-id': `noscript-user-1-${framework}` },
      });
      assert.equal(res.status, 200, `[${framework}] Baseline request ${i} failed: ${res.status}`);
    }

    const preMetrics = await (await fetch(`${address}/internal/metrics`)).json();
    assert.equal(preMetrics.noscriptReloads, 0);
    console.log(
      `[${framework.toUpperCase()}] 1. Baseline 5 requests succeeded (noscriptReloads = ${preMetrics.noscriptReloads})`
    );

    await adminRedis.script('FLUSH');
    console.log(`[${framework.toUpperCase()}] 2. Executed Redis SCRIPT FLUSH mid-traffic`);

    const concurrentBurst = await Promise.all(
      Array.from({ length: 15 }, (_, idx) =>
        fetch(`${address}/api/v1/search`, {
          headers: { 'x-user-id': `noscript-burst-${framework}-${idx}` },
        })
      )
    );

    for (const [idx, res] of concurrentBurst.entries()) {
      assert.equal(
        res.status,
        200,
        `[${framework}] Post-flush burst ${idx} dropped: ${res.status}`
      );
    }

    for (let i = 0; i < 5; i += 1) {
      const res = await fetch(`${address}/api/v1/search`, {
        headers: { 'x-user-id': `noscript-user-2-${framework}` },
      });
      assert.equal(res.status, 200);
    }

    const postMetrics = await (await fetch(`${address}/internal/metrics`)).json();
    console.log(
      `[${framework.toUpperCase()}] 3. All 20 post-flush requests succeeded with 200 OK (noscriptReloads = ${postMetrics.noscriptReloads})`
    );
    assert.ok(postMetrics.noscriptReloads >= 1);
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
    console.log('\n=== Script Eviction Recovery Test (SCRIPT FLUSH -> NOSCRIPT auto-reload) ===\n');
    const target = (process.env.FRAMEWORK ?? 'both').toLowerCase();
    if (target === 'fastify' || target === 'both') {
      await runForFramework('fastify', adminRedis);
    }
    if (target === 'express' || target === 'both') {
      await runForFramework('express', adminRedis);
    }
    console.log(
      '\nPASS: Both gateways recovered seamlessly from Redis SCRIPT FLUSH without dropping requests.\n'
    );
  } finally {
    await adminRedis.quit();
  }
}

main().catch((err) => {
  console.error('NOSCRIPT recovery test failed:', err);
  process.exit(1);
});
