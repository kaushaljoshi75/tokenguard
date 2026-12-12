import type { IRateLimiter, IRateLimiterRegistry, StrategyName } from '../core/interfaces.js';

/**
 * Registry mapping StrategyName keys to IRateLimiter implementations (OCP).
 * New rate-limiting algorithms can be registered without altering middleware code.
 */
export class RateLimiterRegistry implements IRateLimiterRegistry {
  private readonly strategies = new Map<StrategyName, IRateLimiter>();

  constructor(limiters: IRateLimiter[] = []) {
    for (const limiter of limiters) {
      this.register(limiter);
    }
  }

  public register(limiter: IRateLimiter): void {
    this.strategies.set(limiter.name, limiter);
  }

  public has(strategy: string): strategy is StrategyName {
    return this.strategies.has(strategy as StrategyName);
  }

  public get(strategy: StrategyName): IRateLimiter {
    const limiter = this.strategies.get(strategy);
    if (!limiter) {
      throw new Error(`Rate limiter strategy "${strategy}" is not registered`);
    }
    return limiter;
  }

  public async initAll(): Promise<void> {
    await Promise.all(Array.from(this.strategies.values(), (limiter) => limiter.init()));
  }
}
