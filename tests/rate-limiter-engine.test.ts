import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { IRateLimiter, IRedisRoundTripTracker } from '../src/core/interfaces.js';
import { RateLimiterEngine } from '../src/core/rate-limiter.engine.js';
import { RateLimiterRegistry } from '../src/limiters/limiter.registry.js';
import { LimiterMetricsCollector } from '../src/metrics/limiter-metrics.js';
import { CircuitBreaker } from '../src/resilience/circuit-breaker.js';

function createRoundTripStub(): IRedisRoundTripTracker {
  return {
    async runWithTracking<T>(fn: () => Promise<T>) {
      const result = await fn();
      return { result, roundTrips: 1 };
    },
    getCurrentRoundTrips: () => 1,
    getTotalCommands: () => 1,
    resetTotalCommands: () => {},
  };
}

const RULE = { capacity: 5, refillRatePerMs: 0.001, windowMs: 1000 };

describe('RateLimiterEngine', () => {
  it('returns allowed and rate_limited outcomes and records metrics', async () => {
    let call = 0;
    const limiter: IRateLimiter = {
      name: 'token-bucket',
      async init() {},
      async consume() {
        call += 1;
        return {
          allowed: call === 1,
          remaining: call === 1 ? 4 : 0,
          retryAfterMs: call === 1 ? 0 : 1400,
          strategy: 'token-bucket',
        };
      },
    };

    const metrics = new LimiterMetricsCollector();
    const engine = new RateLimiterEngine(
      new RateLimiterRegistry([limiter]),
      new CircuitBreaker({ hardTimeoutMs: 10, failureThreshold: 3, resetTimeoutMs: 1000 }),
      createRoundTripStub(),
      metrics
    );

    const allowed = await engine.evaluate({
      userKey: 'alice',
      policy: 'fail-open',
      rule: RULE,
    });
    assert.equal(allowed.kind, 'allowed');
    if (allowed.kind === 'allowed') {
      assert.equal(allowed.remaining, 4);
      assert.equal(allowed.roundTrips, 1);
    }

    const limited = await engine.evaluate({
      userKey: 'alice',
      policy: 'fail-open',
      rule: RULE,
    });
    assert.equal(limited.kind, 'rate_limited');
    if (limited.kind === 'rate_limited') {
      assert.equal(limited.retryAfterSeconds, 2);
    }

    const counters = metrics.getCounters();
    assert.equal(counters.totalRequests, 2);
    assert.equal(counters.allowedRequests, 1);
    assert.equal(counters.rateLimitedRequests, 1);
  });

  it('returns fail_open_bypass and fail_closed_reject outcomes on timeout', async () => {
    const slowLimiter: IRateLimiter = {
      name: 'token-bucket',
      async init() {},
      async consume() {
        await new Promise((r) => setTimeout(r, 30));
        return { allowed: true, remaining: 4, retryAfterMs: 0, strategy: 'token-bucket' };
      },
    };

    const metrics = new LimiterMetricsCollector();
    const engine = new RateLimiterEngine(
      new RateLimiterRegistry([slowLimiter]),
      new CircuitBreaker({ hardTimeoutMs: 5, failureThreshold: 5, resetTimeoutMs: 1000 }),
      createRoundTripStub(),
      metrics,
      7
    );

    const openOutcome = await engine.evaluate({
      userKey: 'bob',
      policy: 'fail-open',
      rule: RULE,
    });
    assert.equal(openOutcome.kind, 'fail_open_bypass');
    assert.equal(openOutcome.reason, 'timeout');

    const closedOutcome = await engine.evaluate({
      userKey: 'bob',
      policy: 'fail-closed',
      rule: RULE,
    });
    assert.equal(closedOutcome.kind, 'fail_closed_reject');
    assert.equal(closedOutcome.reason, 'timeout');
    if (closedOutcome.kind === 'fail_closed_reject') {
      assert.equal(closedOutcome.retryAfterSeconds, 7);
    }

    const counters = metrics.getCounters();
    assert.equal(counters.failOpenBypasses, 1);
    assert.equal(counters.failClosedRejections, 1);
  });
});
