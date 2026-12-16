import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  CircuitBreaker,
  CircuitOpenError,
  CircuitTimeoutError,
} from '../src/resilience/circuit-breaker.js';

describe('CircuitBreaker', () => {
  it('allows healthy operations and keeps state CLOSED', async () => {
    const breaker = new CircuitBreaker({
      hardTimeoutMs: 25,
      failureThreshold: 3,
      resetTimeoutMs: 200,
    });

    const value = await breaker.execute(async () => 'ok');
    assert.equal(value, 'ok');

    const snapshot = breaker.getSnapshot();
    assert.equal(snapshot.state, 'CLOSED');
    assert.equal(snapshot.consecutiveFailures, 0);
    assert.equal(snapshot.totalFailures, 0);
  });

  it('enforces hard timeout with CircuitTimeoutError', async () => {
    const breaker = new CircuitBreaker({
      hardTimeoutMs: 5,
      failureThreshold: 3,
      resetTimeoutMs: 200,
    });

    await assert.rejects(
      () =>
        breaker.execute(
          () => new Promise<string>((resolve) => setTimeout(() => resolve('late'), 50))
        ),
      CircuitTimeoutError
    );

    const snapshot = breaker.getSnapshot();
    assert.equal(snapshot.totalTimeouts, 1);
    assert.equal(snapshot.consecutiveFailures, 1);
    assert.equal(snapshot.state, 'CLOSED');
  });

  it('transitions CLOSED -> OPEN -> HALF_OPEN -> CLOSED', async () => {
    const breaker = new CircuitBreaker({
      hardTimeoutMs: 25,
      failureThreshold: 2,
      resetTimeoutMs: 40,
    });

    // 2 consecutive failures trip the breaker to OPEN
    await assert.rejects(() =>
      breaker.execute(async () => {
        throw new Error('redis down');
      })
    );
    await assert.rejects(() =>
      breaker.execute(async () => {
        throw new Error('redis down');
      })
    );

    assert.equal(breaker.getSnapshot().state, 'OPEN');

    // Immediate call while OPEN short-circuits with CircuitOpenError
    await assert.rejects(() => breaker.execute(async () => 'should-not-run'), CircuitOpenError);
    assert.equal(breaker.getSnapshot().totalShortCircuits, 1);

    // Wait past resetTimeoutMs -> HALF_OPEN -> successful probe closes circuit
    await new Promise((r) => setTimeout(r, 55));
    assert.equal(breaker.getSnapshot().state, 'HALF_OPEN');

    const probeResult = await breaker.execute(async () => 'recovered');
    assert.equal(probeResult, 'recovered');
    assert.equal(breaker.getSnapshot().state, 'CLOSED');
    assert.equal(breaker.getSnapshot().consecutiveFailures, 0);
  });

  it('re-opens immediately if HALF_OPEN probe fails and blocks concurrent probes', async () => {
    const breaker = new CircuitBreaker({
      hardTimeoutMs: 50,
      failureThreshold: 2,
      resetTimeoutMs: 30,
    });

    for (let i = 0; i < 2; i += 1) {
      await assert.rejects(() =>
        breaker.execute(async () => {
          throw new Error('fail');
        })
      );
    }

    await new Promise((r) => setTimeout(r, 40));

    // Start a slow failing probe in HALF_OPEN and fire a concurrent call
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });

    const slowProbe = breaker.execute(async () => {
      await probeGate;
      throw new Error('probe failed');
    });

    await assert.rejects(() => breaker.execute(async () => 'concurrent'), CircuitOpenError);

    releaseProbe();
    await assert.rejects(() => slowProbe, /probe failed/);
    assert.equal(breaker.getSnapshot().state, 'OPEN');
  });
});
