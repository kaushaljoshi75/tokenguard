import type Redis from 'ioredis';
import type { IRateLimiter, RateLimitResult, RateLimitRule } from '../core/interfaces.js';

/**
 * Intentionally non-atomic GET + INCR baseline used to demonstrate TOCTOU
 * (Time-of-Check to Time-of-Use) race conditions under concurrent bursts.
 */
export class NaiveCounterLimiter implements IRateLimiter {
  public readonly name = 'naive' as const;

  constructor(private readonly redis: Pick<Redis, 'get' | 'incr' | 'pexpire'>) {}

  public async init(): Promise<void> {
    // No Lua script to preload
  }

  public async consume(userKey: string, rule: RateLimitRule): Promise<RateLimitResult> {
    const key = `rl:naive:${userKey}`;
    const raw = await this.redis.get(key);
    const current = raw ? parseInt(raw, 10) : 0;

    if (current >= rule.capacity) {
      return {
        allowed: false,
        remaining: 0,
        retryAfterMs: rule.windowMs,
        strategy: this.name,
      };
    }

    const updated = await this.redis.incr(key);
    if (updated === 1) {
      await this.redis.pexpire(key, rule.windowMs);
    }

    return {
      allowed: true,
      remaining: Math.max(0, rule.capacity - updated),
      retryAfterMs: 0,
      strategy: this.name,
    };
  }
}
