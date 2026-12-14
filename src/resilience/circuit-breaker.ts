import type { CircuitBreakerSnapshot, CircuitState, ICircuitBreaker } from '../core/interfaces.js';

export interface CircuitBreakerConfig {
  readonly hardTimeoutMs: number;
  readonly failureThreshold: number;
  readonly resetTimeoutMs: number;
}

export class CircuitTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Redis operation exceeded ${timeoutMs}ms hard timeout`);
    this.name = 'CircuitTimeoutError';
  }
}

export class CircuitOpenError extends Error {
  constructor() {
    super('Circuit breaker is OPEN; short-circuiting Redis call');
    this.name = 'CircuitOpenError';
  }
}

/**
 * Deterministic Circuit Breaker state machine (CLOSED -> OPEN -> HALF_OPEN)
 * enforcing a strict hard timeout around every wrapped Redis call.
 */
export class CircuitBreaker implements ICircuitBreaker {
  private state: CircuitState = 'CLOSED';
  private consecutiveFailures = 0;
  private totalFailures = 0;
  private totalTimeouts = 0;
  private totalShortCircuits = 0;
  private openTransitions = 0;
  private lastOpenedAt: number | null = null;
  private halfOpenProbeInFlight = false;

  constructor(private readonly config: CircuitBreakerConfig) {}

  public getSnapshot(): CircuitBreakerSnapshot {
    return {
      state: this.resolveCurrentState(),
      consecutiveFailures: this.consecutiveFailures,
      totalFailures: this.totalFailures,
      totalTimeouts: this.totalTimeouts,
      totalShortCircuits: this.totalShortCircuits,
      openTransitions: this.openTransitions,
      lastOpenedAt: this.lastOpenedAt,
    };
  }

  public reset(): void {
    this.state = 'CLOSED';
    this.consecutiveFailures = 0;
    this.totalFailures = 0;
    this.totalTimeouts = 0;
    this.totalShortCircuits = 0;
    this.openTransitions = 0;
    this.lastOpenedAt = null;
    this.halfOpenProbeInFlight = false;
  }

  private resolveCurrentState(): CircuitState {
    if (
      this.state === 'OPEN' &&
      this.lastOpenedAt !== null &&
      Date.now() - this.lastOpenedAt >= this.config.resetTimeoutMs
    ) {
      this.state = 'HALF_OPEN';
      this.halfOpenProbeInFlight = false;
    }
    return this.state;
  }

  public async execute<T>(operation: () => Promise<T>): Promise<T> {
    const state = this.resolveCurrentState();

    if (state === 'OPEN') {
      this.totalShortCircuits += 1;
      throw new CircuitOpenError();
    }

    if (state === 'HALF_OPEN') {
      if (this.halfOpenProbeInFlight) {
        this.totalShortCircuits += 1;
        throw new CircuitOpenError();
      }
      this.halfOpenProbeInFlight = true;
    }

    let timer: NodeJS.Timeout | undefined;
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new CircuitTimeoutError(this.config.hardTimeoutMs));
        }, this.config.hardTimeoutMs);
      });

      const result = await Promise.race([operation(), timeoutPromise]);
      this.recordSuccess();
      return result;
    } catch (err) {
      this.recordFailure(err);
      throw err;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (this.state === 'HALF_OPEN') {
        this.halfOpenProbeInFlight = false;
      }
    }
  }

  private recordSuccess(): void {
    this.consecutiveFailures = 0;
    if (this.state === 'HALF_OPEN' || this.state === 'OPEN') {
      this.state = 'CLOSED';
      this.lastOpenedAt = null;
    }
  }

  private recordFailure(err: unknown): void {
    this.totalFailures += 1;
    this.consecutiveFailures += 1;

    if (
      err instanceof CircuitTimeoutError ||
      (err instanceof Error && err.message.toLowerCase().includes('timed out'))
    ) {
      this.totalTimeouts += 1;
    }

    if (this.state === 'HALF_OPEN' || this.consecutiveFailures >= this.config.failureThreshold) {
      if (this.state !== 'OPEN') {
        this.openTransitions += 1;
      }
      this.state = 'OPEN';
      this.lastOpenedAt = Date.now();
    }
  }
}
