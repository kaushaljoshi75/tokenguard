import type {
  ILuaScriptExecutor,
  IRateLimiter,
  RateLimitResult,
  RateLimitRule,
} from '../core/interfaces.js';

/**
 * Atomic distributed Token Bucket rate limiter backed by a Redis HASH
 * (`tokens`, `last_refill`) and a single-round-trip Lua script via EVALSHA.
 */
export class TokenBucketLimiter implements IRateLimiter {
  public readonly name = 'token-bucket' as const;

  constructor(private readonly scriptExecutor: ILuaScriptExecutor) {}

  public async init(): Promise<void> {
    await this.scriptExecutor.load();
  }

  public getNoscriptReloadCount(): number {
    return this.scriptExecutor.getNoscriptReloadCount();
  }

  public resetNoscriptReloadCount(): void {
    this.scriptExecutor.resetNoscriptReloadCount();
  }

  public async consume(userKey: string, rule: RateLimitRule): Promise<RateLimitResult> {
    const key = `rl:tb:${userKey}`;
    const reply = await this.scriptExecutor.evalSha<[number, number, number]>(
      [key],
      [rule.capacity, rule.refillRatePerMs, 1]
    );

    return {
      allowed: reply[0] === 1,
      remaining: Number(reply[1]),
      retryAfterMs: Number(reply[2]),
      strategy: this.name,
    };
  }
}
