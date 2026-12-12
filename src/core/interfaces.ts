/** Supported rate-limiting algorithm identifiers. */
export type StrategyName = 'token-bucket' | 'naive' | 'sliding-window';

/** Supported per-route degradation policies when Redis is unreachable or times out. */
export type FailurePolicy = 'fail-open' | 'fail-closed';

/** Circuit breaker state machine states. */
export type CircuitState = 'CLOSED' | 'OPEN' | 'HALF_OPEN';

/** Classified failure reason when Redis cannot complete a rate-limit check. */
export type FailureReason = 'timeout' | 'circuit_open' | 'redis_error';

/** Per-route rate-limiting quota parameters. */
export interface RateLimitRule {
  /** Maximum burst capacity (tokens or requests). */
  readonly capacity: number;
  /** Token replenishment rate in tokens per millisecond (used by Token Bucket). */
  readonly refillRatePerMs: number;
  /** Sliding/fixed window duration in milliseconds. */
  readonly windowMs: number;
}

/** Normalized decision returned by every IRateLimiter implementation. */
export interface RateLimitResult {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly retryAfterMs: number;
  readonly strategy: StrategyName;
}

/** Strategy interface implemented interchangeably by all rate limiters (LSP). */
export interface IRateLimiter {
  readonly name: StrategyName;
  init(): Promise<void>;
  consume(userKey: string, rule: RateLimitRule): Promise<RateLimitResult>;
}

/** Registry resolving strategy names to concrete IRateLimiter implementations (OCP). */
export interface IRateLimiterRegistry {
  register(limiter: IRateLimiter): void;
  get(strategy: StrategyName): IRateLimiter;
  has(strategy: string): strategy is StrategyName;
  initAll(): Promise<void>;
}

/** Executes Redis Lua scripts via EVALSHA with transparent NOSCRIPT recovery. */
export interface ILuaScriptExecutor {
  load(): Promise<string>;
  evalSha<TResult>(keys: string[], args: Array<string | number>): Promise<TResult>;
  getNoscriptReloadCount(): number;
  resetNoscriptReloadCount(): void;
}

/** Point-in-time diagnostic snapshot of a circuit breaker. */
export interface CircuitBreakerSnapshot {
  readonly state: CircuitState;
  readonly consecutiveFailures: number;
  readonly totalFailures: number;
  readonly totalTimeouts: number;
  readonly totalShortCircuits: number;
  readonly openTransitions: number;
  readonly lastOpenedAt: number | null;
}

/** Fault-isolation abstraction wrapping Redis calls with a hard timeout (DIP). */
export interface ICircuitBreaker {
  execute<T>(operation: () => Promise<T>): Promise<T>;
  getSnapshot(): CircuitBreakerSnapshot;
  reset(): void;
}

/** Latency distribution summary in milliseconds. */
export interface LatencySummary {
  readonly count: number;
  readonly meanMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly p99Ms: number;
  readonly maxMs: number;
}

/** Snapshot of request-level rate limiter counters. */
export interface LimiterCounters {
  readonly totalRequests: number;
  readonly allowedRequests: number;
  readonly rateLimitedRequests: number;
  readonly failOpenBypasses: number;
  readonly failClosedRejections: number;
  readonly redisRoundTripsOnLimiter: number;
}

/** Segregated metrics interface consumed by the core engine and observability endpoints (ISP). */
export interface IMetricsRecorder {
  recordRequest(): void;
  recordAllowed(elapsedMs: number, roundTrips: number): void;
  recordRateLimited(elapsedMs: number, roundTrips: number): void;
  recordFailOpenBypass(elapsedMs: number, roundTrips: number): void;
  recordFailClosedRejection(elapsedMs: number, roundTrips: number): void;
  getLatencySummary(): LatencySummary;
  getCounters(): LimiterCounters;
  reset(): void;
}

/** Segregated interface for tracking per-request Redis network round-trips (ISP). */
export interface IRedisRoundTripTracker {
  runWithTracking<T>(fn: () => Promise<T>): Promise<{ result: T; roundTrips: number }>;
  getCurrentRoundTrips(): number;
  getTotalCommands(): number;
  resetTotalCommands(): void;
}

/** Framework-agnostic evaluation outcome returned by RateLimiterEngine. */
export type RateLimitOutcome =
  | {
      readonly kind: 'allowed';
      readonly strategy: StrategyName;
      readonly policy: FailurePolicy;
      readonly remaining: number;
      readonly elapsedMs: number;
      readonly roundTrips: number;
    }
  | {
      readonly kind: 'rate_limited';
      readonly strategy: StrategyName;
      readonly policy: FailurePolicy;
      readonly remaining: number;
      readonly retryAfterMs: number;
      readonly retryAfterSeconds: number;
      readonly elapsedMs: number;
      readonly roundTrips: number;
    }
  | {
      readonly kind: 'fail_open_bypass';
      readonly policy: 'fail-open';
      readonly reason: FailureReason;
      readonly elapsedMs: number;
      readonly roundTrips: number;
      readonly circuitState: CircuitState;
      readonly errorMessage: string;
    }
  | {
      readonly kind: 'fail_closed_reject';
      readonly policy: 'fail-closed';
      readonly reason: FailureReason;
      readonly retryAfterSeconds: number;
      readonly elapsedMs: number;
      readonly roundTrips: number;
      readonly circuitState: CircuitState;
      readonly errorMessage: string;
    };

/** Core rate-limiting evaluation engine contract used by HTTP adapters (DIP). */
export interface IRateLimiterEngine {
  evaluate(params: {
    userKey: string;
    requestedStrategy?: string;
    defaultStrategy?: StrategyName;
    policy: FailurePolicy;
    rule: RateLimitRule;
  }): Promise<RateLimitOutcome>;
}
