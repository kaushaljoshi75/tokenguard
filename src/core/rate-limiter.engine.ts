import type {
  FailurePolicy,
  FailureReason,
  ICircuitBreaker,
  IMetricsRecorder,
  IRateLimiterEngine,
  IRateLimiterRegistry,
  IRedisRoundTripTracker,
  RateLimitOutcome,
  RateLimitRule,
  StrategyName,
} from './interfaces.js';
import { CircuitOpenError, CircuitTimeoutError } from '../resilience/circuit-breaker.js';

/**
 * Framework-agnostic rate-limiting evaluation engine (SRP + DIP).
 * HTTP framework adapters (Fastify, Express, etc.) delegate quota evaluation,
 * circuit breaking, RTT tracking, and metrics recording here and only translate
 * the returned RateLimitOutcome into framework-specific HTTP responses.
 */
export class RateLimiterEngine implements IRateLimiterEngine {
  constructor(
    private readonly limiterRegistry: IRateLimiterRegistry,
    private readonly circuitBreaker: ICircuitBreaker,
    private readonly roundTripTracker: IRedisRoundTripTracker,
    private readonly metrics: IMetricsRecorder,
    private readonly failClosedRetryAfterSeconds = 5
  ) {}

  public async evaluate(params: {
    userKey: string;
    requestedStrategy?: string;
    defaultStrategy?: StrategyName;
    policy: FailurePolicy;
    rule: RateLimitRule;
  }): Promise<RateLimitOutcome> {
    const strategy: StrategyName =
      params.requestedStrategy && this.limiterRegistry.has(params.requestedStrategy)
        ? params.requestedStrategy
        : (params.defaultStrategy ?? 'token-bucket');

    const limiter = this.limiterRegistry.get(strategy);
    this.metrics.recordRequest();

    const startNs = process.hrtime.bigint();

    try {
      const { result, roundTrips } = await this.roundTripTracker.runWithTracking(() =>
        this.circuitBreaker.execute(() => limiter.consume(params.userKey, params.rule))
      );

      const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;

      if (!result.allowed) {
        this.metrics.recordRateLimited(elapsedMs, roundTrips);
        return {
          kind: 'rate_limited',
          strategy: result.strategy,
          policy: params.policy,
          remaining: result.remaining,
          retryAfterMs: result.retryAfterMs,
          retryAfterSeconds: Math.max(1, Math.ceil(result.retryAfterMs / 1000)),
          elapsedMs,
          roundTrips,
        };
      }

      this.metrics.recordAllowed(elapsedMs, roundTrips);
      return {
        kind: 'allowed',
        strategy: result.strategy,
        policy: params.policy,
        remaining: result.remaining,
        elapsedMs,
        roundTrips,
      };
    } catch (err) {
      const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
      const roundTrips = this.roundTripTracker.getCurrentRoundTrips();
      const reason = this.classifyFailureReason(err);
      const errorMessage = err instanceof Error ? err.message : String(err);
      const circuitState = this.circuitBreaker.getSnapshot().state;

      if (params.policy === 'fail-open') {
        this.metrics.recordFailOpenBypass(elapsedMs, roundTrips);
        return {
          kind: 'fail_open_bypass',
          policy: 'fail-open',
          reason,
          elapsedMs,
          roundTrips,
          circuitState,
          errorMessage,
        };
      }

      this.metrics.recordFailClosedRejection(elapsedMs, roundTrips);
      return {
        kind: 'fail_closed_reject',
        policy: 'fail-closed',
        reason,
        retryAfterSeconds: this.failClosedRetryAfterSeconds,
        elapsedMs,
        roundTrips,
        circuitState,
        errorMessage,
      };
    }
  }

  private classifyFailureReason(err: unknown): FailureReason {
    if (err instanceof CircuitOpenError) {
      return 'circuit_open';
    }
    const isTimeout =
      err instanceof CircuitTimeoutError ||
      (err instanceof Error && err.message.toLowerCase().includes('timed out'));
    return isTimeout ? 'timeout' : 'redis_error';
  }
}
