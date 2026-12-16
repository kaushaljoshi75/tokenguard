import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { ILuaScriptExecutor, RateLimitRule } from '../src/core/interfaces.js';
import { RateLimiterRegistry } from '../src/limiters/limiter.registry.js';
import { NaiveCounterLimiter } from '../src/limiters/naive-counter.limiter.js';
import { SlidingWindowLimiter } from '../src/limiters/sliding-window.limiter.js';
import { TokenBucketLimiter } from '../src/limiters/token-bucket.limiter.js';
import { LuaScriptLoader } from '../src/redis/lua-script.loader.js';

const DEFAULT_RULE: RateLimitRule = {
  capacity: 5,
  refillRatePerMs: 0.001,
  windowMs: 5000,
};

describe('LuaScriptLoader', () => {
  it('loads script SHA once, coalesces loads, and auto-recovers from NOSCRIPT', async () => {
    let scriptLoadCalls = 0;
    let shouldThrowNoscript = false;

    const fakeRedis = {
      async script(_cmd: string, _source: string) {
        scriptLoadCalls += 1;
        return `sha-${scriptLoadCalls}`;
      },
      async evalsha(sha: string) {
        if (shouldThrowNoscript) {
          shouldThrowNoscript = false;
          throw new Error('NOSCRIPT No matching script. Please use EVAL.');
        }
        return [1, 4, 0, sha];
      },
    };

    const loader = new LuaScriptLoader(
      fakeRedis as unknown as Parameters<typeof LuaScriptLoader.prototype.load> extends never
        ? never
        : never,
      path.resolve(__dirname, '../src/redis/lua/token-bucket.lua')
    );

    // Concurrent initial loads should coalesce into a single SCRIPT LOAD
    const [shaA, shaB] = await Promise.all([loader.load(), loader.load()]);
    assert.equal(shaA, 'sha-1');
    assert.equal(shaB, 'sha-1');
    assert.equal(scriptLoadCalls, 1);

    // Simulate Redis SCRIPT FLUSH causing NOSCRIPT
    shouldThrowNoscript = true;
    const reply = await loader.evalSha<[number, number, number, string]>(
      ['rl:tb:u1'],
      [5, 0.001, 1]
    );
    assert.equal(reply[0], 1);
    assert.equal(reply[3], 'sha-2');
    assert.equal(loader.getNoscriptReloadCount(), 1);
  });
});

describe('Rate Limiters & Registry', () => {
  it('TokenBucketLimiter maps Lua reply tuples accurately', async () => {
    const fakeExecutor: ILuaScriptExecutor = {
      async load() {
        return 'sha';
      },
      async evalSha<TResult>() {
        return [0, 0.25, 750] as unknown as TResult;
      },
      getNoscriptReloadCount: () => 0,
      resetNoscriptReloadCount: () => {},
    };

    const limiter = new TokenBucketLimiter(fakeExecutor);
    const result = await limiter.consume('user-1', DEFAULT_RULE);

    assert.deepEqual(result, {
      allowed: false,
      remaining: 0.25,
      retryAfterMs: 750,
      strategy: 'token-bucket',
    });
  });

  it('SlidingWindowLimiter passes unique member IDs and maps reply', async () => {
    const seenMembers: string[] = [];
    const fakeExecutor: ILuaScriptExecutor = {
      async load() {
        return 'sha';
      },
      async evalSha<TResult>(_keys: string[], args: Array<string | number>) {
        seenMembers.push(String(args[2]));
        return [1, 4, 0] as unknown as TResult;
      },
      getNoscriptReloadCount: () => 0,
      resetNoscriptReloadCount: () => {},
    };

    const limiter = new SlidingWindowLimiter(fakeExecutor);
    const r1 = await limiter.consume('user-1', DEFAULT_RULE);
    const r2 = await limiter.consume('user-1', DEFAULT_RULE);

    assert.equal(r1.allowed, true);
    assert.equal(r1.strategy, 'sliding-window');
    assert.notEqual(seenMembers[0], seenMembers[1]);
    assert.equal(r2.remaining, 4);
  });

  it('NaiveCounterLimiter rejects once stored count reaches capacity', async () => {
    let store = 0;
    let ttlSet = 0;

    const fakeRedis = {
      async get() {
        return store === 0 ? null : String(store);
      },
      async incr() {
        store += 1;
        return store;
      },
      async pexpire(_k: string, ms: number) {
        ttlSet = ms;
        return 1;
      },
    };

    const limiter = new NaiveCounterLimiter(fakeRedis);
    for (let i = 0; i < 5; i += 1) {
      const res = await limiter.consume('u1', DEFAULT_RULE);
      assert.equal(res.allowed, true);
    }
    assert.equal(ttlSet, DEFAULT_RULE.windowMs);

    const blocked = await limiter.consume('u1', DEFAULT_RULE);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.remaining, 0);
  });

  it('RateLimiterRegistry registers, resolves, and initializes strategies', async () => {
    let initialized = false;
    const stubLimiter = {
      name: 'token-bucket' as const,
      async init() {
        initialized = true;
      },
      async consume() {
        return { allowed: true, remaining: 4, retryAfterMs: 0, strategy: 'token-bucket' as const };
      },
    };

    const registry = new RateLimiterRegistry([stubLimiter]);
    assert.equal(registry.has('token-bucket'), true);
    assert.equal(registry.has('unknown'), false);
    await registry.initAll();
    assert.equal(initialized, true);
    assert.throws(() => registry.get('naive'));
  });
});
