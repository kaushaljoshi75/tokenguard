# Changelog

All notable changes to **TokenGuard** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-12-17

### Added

- **Framework-Agnostic Core (`src/core/`):** `RateLimiterEngine` (`IRateLimiterEngine`) and `createRateLimiterRuntime` composition root decoupled from HTTP frameworks.
- **Rate-Limiting Strategies (`src/limiters/`, `src/redis/lua/`):**
  - Primary **Atomic Lua Token Bucket** (`HASH` with `tokens`, `last_refill`, Redis server `TIME`, `PEXPIRE`).
  - Baseline **Sliding Window Log** (`ZSET` via `ZREMRANGEBYSCORE`, `ZCARD`, `ZADD`, `PEXPIRE`).
  - Baseline **Naive `GET + INCR`** counter demonstrating TOCTOU race conditions.
- **Lua Script Cache Recovery (`src/redis/lua-script.loader.ts`):** `EVALSHA` execution with coalesced `SCRIPT LOAD` and automatic `NOSCRIPT` retry recovery.
- **Fail-Fast Redis Primary Client (`src/redis/primary-redis.client.ts`):** Configured with `commandTimeout: 5`, `enableOfflineQueue: false`, `maxRetriesPerRequest: 0`, `role: 'master'`, startup `ROLE` validation, and `AsyncLocalStorage` per-request RTT tracking.
- **Resilience & Policies (`src/resilience/circuit-breaker.ts`):** `CLOSED -> OPEN -> HALF_OPEN` circuit breaker with 5 ms hard timeout and configurable per-route `fail-open` (`200 OK`) / `fail-closed` (`503` + `Retry-After`) policies.
- **Standalone HTTP Services & Subpath Exports:**
  - `tokenguard/fastify` (`src/services/fastify/`, port `3000`)
  - `tokenguard/express` (`src/services/express/`, port `3001`)
  - Barrel exports (`src/index.ts`) for plug-and-play adoption.
- **Infrastructure & Verification Suites:** `Dockerfile`, `docker-compose.yml` (`redis:7-alpine`, `gateway-fastify`, `gateway-express`, optional `nginx` proxy), unit tests (`tests/*.test.ts`), concurrency/NOSCRIPT/chaos tests, and 1,000,000-user / 1,000,000-request benchmarks (`BENCHMARKS.md`).
