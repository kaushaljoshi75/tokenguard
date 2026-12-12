import path from 'node:path';
import {
  loadGatewayConfig,
  type GatewayConfig,
  type GatewayConfigOverrides,
} from '../config/gateway.config.js';
import { RateLimiterRegistry } from '../limiters/limiter.registry.js';
import { NaiveCounterLimiter } from '../limiters/naive-counter.limiter.js';
import { SlidingWindowLimiter } from '../limiters/sliding-window.limiter.js';
import { TokenBucketLimiter } from '../limiters/token-bucket.limiter.js';
import { LimiterMetricsCollector } from '../metrics/limiter-metrics.js';
import { LuaScriptLoader } from '../redis/lua-script.loader.js';
import { PrimaryRedisClient } from '../redis/primary-redis.client.js';
import { CircuitBreaker } from '../resilience/circuit-breaker.js';
import type { RateLimitRule } from './interfaces.js';
import { RateLimiterEngine } from './rate-limiter.engine.js';

export interface RateLimiterRuntime {
  readonly config: GatewayConfig;
  readonly redis: PrimaryRedisClient;
  readonly tokenBucket: TokenBucketLimiter;
  readonly limiterRegistry: RateLimiterRegistry;
  readonly circuitBreaker: CircuitBreaker;
  readonly metrics: LimiterMetricsCollector;
  readonly engine: RateLimiterEngine;
  readonly defaultRule: RateLimitRule;
  getMetricsSnapshot(): Record<string, unknown>;
  resetMetrics(): void;
  close(): Promise<void>;
}

/**
 * Shared composition root initializing Redis, Lua scripts, rate limiters,
 * circuit breaker, and the framework-agnostic RateLimiterEngine.
 * Consumed identically by both the Fastify and Express services.
 */
export async function createRateLimiterRuntime(
  overrides: GatewayConfigOverrides = {}
): Promise<RateLimiterRuntime> {
  const config = loadGatewayConfig(overrides);

  const redis = new PrimaryRedisClient(config.redis);
  await redis.verifyPrimaryRole();

  const luaDir = path.resolve(__dirname, '../redis/lua');
  const tokenBucketLoader = new LuaScriptLoader(
    redis.client,
    path.join(luaDir, 'token-bucket.lua')
  );
  const slidingWindowLoader = new LuaScriptLoader(
    redis.client,
    path.join(luaDir, 'sliding-window.lua')
  );

  const tokenBucket = new TokenBucketLimiter(tokenBucketLoader);
  const naive = new NaiveCounterLimiter(redis.client);
  const slidingWindow = new SlidingWindowLimiter(slidingWindowLoader);

  const limiterRegistry = new RateLimiterRegistry([tokenBucket, naive, slidingWindow]);
  await limiterRegistry.initAll();

  const circuitBreaker = new CircuitBreaker(config.circuitBreaker);
  const metrics = new LimiterMetricsCollector();
  const engine = new RateLimiterEngine(limiterRegistry, circuitBreaker, redis, metrics, 5);

  const defaultRule: RateLimitRule = {
    capacity: config.rateLimit.defaultCapacity,
    refillRatePerMs: config.rateLimit.defaultRefillRatePerMs,
    windowMs: config.rateLimit.defaultWindowMs,
  };

  return {
    config,
    redis,
    tokenBucket,
    limiterRegistry,
    circuitBreaker,
    metrics,
    engine,
    defaultRule,
    getMetricsSnapshot() {
      const latency = metrics.getLatencySummary();
      const counters = metrics.getCounters();
      const avgRoundTrips =
        counters.totalRequests > 0
          ? Number((counters.redisRoundTripsOnLimiter / counters.totalRequests).toFixed(4))
          : 0;

      return {
        latency,
        metrics: counters,
        avgRedisRoundTripsPerRequest: avgRoundTrips,
        totalRedisCommands: redis.getTotalCommands(),
        noscriptReloads: tokenBucket.getNoscriptReloadCount(),
        circuitBreaker: circuitBreaker.getSnapshot(),
      };
    },
    resetMetrics() {
      metrics.reset();
      redis.resetTotalCommands();
      tokenBucket.resetNoscriptReloadCount();
      circuitBreaker.reset();
    },
    async close() {
      await redis.close();
    },
  };
}
