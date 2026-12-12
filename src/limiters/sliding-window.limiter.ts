import { randomUUID } from 'node:crypto';
import type {
  ILuaScriptExecutor,
  IRateLimiter,
  RateLimitResult,
  RateLimitRule,
} from '../core/interfaces.js';

/**
 * Sliding Window Log baseline backed by a Redis ZSET
 * (`ZREMRANGEBYSCORE`, `ZCARD`, `ZADD`, `PEXPIRE`) executed atomically via Lua.
 */
export class SlidingWindowLimiter implements IRateLimiter {
  public readonly name = 'sliding-window' as const;

  constructor(private readonly scriptExecutor: ILuaScriptExecutor) {}

  public async init(): Promise<void> {
    await this.scriptExecutor.load();
  }

  public async consume(userKey: string, rule: RateLimitRule): Promise<RateLimitResult> {
    const key = `rl:sw:${userKey}`;
    const memberId = `${Date.now()}:${randomUUID()}`;
    const reply = await this.scriptExecutor.evalSha<[number, number, number]>(
      [key],
      [rule.capacity, rule.windowMs, memberId]
    );

    return {
      allowed: reply[0] === 1,
      remaining: Number(reply[1]),
      retryAfterMs: Number(reply[2]),
      strategy: this.name,
    };
  }
}
