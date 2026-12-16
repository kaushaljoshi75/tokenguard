import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import express from 'express';
import Fastify from 'fastify';
import type { IRateLimiter, IRedisRoundTripTracker } from '../src/core/interfaces.js';
import { RateLimiterEngine } from '../src/core/rate-limiter.engine.js';
import { RateLimiterRegistry } from '../src/limiters/limiter.registry.js';
import { LimiterMetricsCollector } from '../src/metrics/limiter-metrics.js';
import { CircuitBreaker } from '../src/resilience/circuit-breaker.js';
import { createExpressRateLimiterMiddleware } from '../src/services/express/express-rate-limiter.middleware.js';
import { createFastifyRateLimiterHook } from '../src/services/fastify/fastify-rate-limiter.middleware.js';

function createStubEngine(mode: 'quota' | 'timeout') {
  let count = 0;
  const limiter: IRateLimiter = {
    name: 'token-bucket',
    async init() {},
    async consume() {
      if (mode === 'timeout') {
        await new Promise((r) => setTimeout(r, 30));
      }
      count += 1;
      return {
        allowed: count === 1,
        remaining: count === 1 ? 1 : 0,
        retryAfterMs: count === 1 ? 0 : 1200,
        strategy: 'token-bucket',
      };
    },
  };

  const rttTracker: IRedisRoundTripTracker = {
    async runWithTracking<T>(fn: () => Promise<T>) {
      const result = await fn();
      return { result, roundTrips: 1 };
    },
    getCurrentRoundTrips: () => 1,
    getTotalCommands: () => 1,
    resetTotalCommands: () => {},
  };

  return new RateLimiterEngine(
    new RateLimiterRegistry([limiter]),
    new CircuitBreaker({ hardTimeoutMs: 5, failureThreshold: 5, resetTimeoutMs: 1000 }),
    rttTracker,
    new LimiterMetricsCollector(),
    5
  );
}

const RULE = { capacity: 2, refillRatePerMs: 0.001, windowMs: 1000 };

describe('Fastify & Express Adapters', () => {
  it('Fastify hook enforces 200, 429, fail-open 200, and fail-closed 503', async () => {
    const quotaEngine = createStubEngine('quota');
    const timeoutEngine = createStubEngine('timeout');

    const app = Fastify({ logger: false });
    app.get(
      '/search',
      {
        preHandler: createFastifyRateLimiterHook(quotaEngine, { policy: 'fail-open', rule: RULE }),
      },
      async () => ({ ok: true })
    );
    app.get(
      '/degraded-open',
      {
        preHandler: createFastifyRateLimiterHook(timeoutEngine, {
          policy: 'fail-open',
          rule: RULE,
        }),
      },
      async () => ({ ok: true })
    );
    app.post(
      '/degraded-closed',
      {
        preHandler: createFastifyRateLimiterHook(timeoutEngine, {
          policy: 'fail-closed',
          rule: RULE,
        }),
      },
      async () => ({ ok: true })
    );

    const r1 = await app.inject({ method: 'GET', url: '/search', headers: { 'x-user-id': 'u1' } });
    assert.equal(r1.statusCode, 200);
    assert.equal(r1.headers['x-ratelimit-strategy'], 'token-bucket');

    const r2 = await app.inject({ method: 'GET', url: '/search', headers: { 'x-user-id': 'u1' } });
    assert.equal(r2.statusCode, 429);
    assert.equal(r2.headers['retry-after'], '2');

    const openRes = await app.inject({ method: 'GET', url: '/degraded-open' });
    assert.equal(openRes.statusCode, 200);
    assert.equal(openRes.headers['x-ratelimit-degraded'], 'timeout');

    const closedRes = await app.inject({ method: 'POST', url: '/degraded-closed' });
    assert.equal(closedRes.statusCode, 503);
    assert.equal(closedRes.headers['retry-after'], '5');

    await app.close();
  });

  it('Express middleware enforces identical 200, 429, fail-open 200, and fail-closed 503', async () => {
    const quotaEngine = createStubEngine('quota');
    const timeoutEngine = createStubEngine('timeout');
    const silentLogger = { warn: () => {} };

    const app = express();
    app.get(
      '/search',
      createExpressRateLimiterMiddleware(quotaEngine, {
        policy: 'fail-open',
        rule: RULE,
        logger: silentLogger,
      }),
      (_req, res) => res.json({ ok: true })
    );
    app.get(
      '/degraded-open',
      createExpressRateLimiterMiddleware(timeoutEngine, {
        policy: 'fail-open',
        rule: RULE,
        logger: silentLogger,
      }),
      (_req, res) => res.json({ ok: true })
    );
    app.post(
      '/degraded-closed',
      createExpressRateLimiterMiddleware(timeoutEngine, {
        policy: 'fail-closed',
        rule: RULE,
        logger: silentLogger,
      }),
      (_req, res) => res.json({ ok: true })
    );

    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const r1 = await fetch(`${baseUrl}/search`, { headers: { 'x-user-id': 'u1' } });
      assert.equal(r1.status, 200);
      assert.equal(r1.headers.get('x-ratelimit-strategy'), 'token-bucket');

      const r2 = await fetch(`${baseUrl}/search`, { headers: { 'x-user-id': 'u1' } });
      assert.equal(r2.status, 429);
      assert.equal(r2.headers.get('retry-after'), '2');

      const openRes = await fetch(`${baseUrl}/degraded-open`);
      assert.equal(openRes.status, 200);
      assert.equal(openRes.headers.get('x-ratelimit-degraded'), 'timeout');

      const closedRes = await fetch(`${baseUrl}/degraded-closed`, { method: 'POST' });
      assert.equal(closedRes.status, 503);
      assert.equal(closedRes.headers.get('retry-after'), '5');
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((e) => (e ? reject(e) : resolve()))
      );
    }
  });
});
