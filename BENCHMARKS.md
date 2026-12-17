# TokenGuard — Verification & Benchmark Report

This report documents the measured verification and benchmark results for both the **Fastify** (`port 3000`) and **Express** (`port 3001`) services sharing the framework-agnostic `RateLimiterEngine` and Redis 7 Lua Token Bucket, including **1,000,000-user** memory profiling and **1,000,000-request** load testing.

## Test Environment & Hardware Configuration

- **Host Machine:** Apple M2 (8-core CPU), 16 GiB Unified Memory (`17,179,869,184` bytes)
- **Host OS:** macOS `27.2.1` (Build `26B131`, `arm64`)
- **Docker Environment:** Docker Desktop (`29.10.2`, Compose `v5.8.1`, `aarch64` Linux VM) allocated **4 vCPUs** and **5.76 GiB RAM** (`6,189,580,288` bytes)
- **Runtime:** Node.js `v22.20.0` (TypeScript `5.7.2`, Fastify `5.2.1`, Express `5.2.1`, `ioredis` `5.4.2`)
- **Redis:** `redis:7-alpine` (`--save "" --appendonly no`, `maxmemory 1gb`, `noeviction`)
- **Redis Client Posture:** `commandTimeout: 5` ms, `enableOfflineQueue: false`, `maxRetriesPerRequest: 0`, `role: 'master'` (verified via `ROLE` on startup)
- **Circuit Breaker:** `hardTimeoutMs: 5` ms, `failureThreshold: 3` (chaos) / `5` (default), `resetTimeoutMs: 2500`–`3000` ms

---

## 1. Unit Test Suite (`npm test`)

- **Result:** **13 / 13** unit tests passed across **5 suites** (`511.84 ms`), covering `CircuitBreaker`, `LuaScriptLoader`, `IRateLimiter` strategies, `RateLimiterEngine`, and both `Fastify` & `Express` adapters.
- **Static Checks:** `tsc --noEmit` (`0` errors) and `prettier --check` (`100%` formatted).

![Unit Tests Proof](./docs/proofs/proof-unit-tests.png)

---

## 2. Fastify vs Express Side-by-Side Load Comparison (10 s, 8 Connections)

Measured against both Dockerized services (`gateway-fastify` on `:3000`, `gateway-express` on `:3001`) communicating with `drl-redis` over the Linux Docker bridge across 50,000 randomized user keys:

| Service | Total Requests (10s) | Avg RPS | HTTP Latency (`p50`/`p90`/`p99`) | Limiter `mean` | Limiter `p50` | Limiter `p95` | Limiter `p99` | Redis RTT/req |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Fastify (`:3000`)** | 162,140 | **14,741.1 req/s** | `0 / 0 / 0 ms` | 0.1467 ms | 0.1256 ms | 0.3084 ms | **0.3897 ms** | 1.0 |
| **Express (`:3001`)** | 97,702 | **9,771.2 req/s** | `0 / 1 / 1 ms` | 0.1944 ms | 0.1299 ms | 0.4436 ms | **0.7786 ms** | 0.9999 |

Both services stay comfortably below the `< 2.0 ms` internal rate-limiter p99 target while keeping `Circuit State: CLOSED`. Fastify delivers **1.51x higher throughput** due to lower HTTP framework overhead.

![Fastify vs Express Comparison](./docs/proofs/proof-fastify-vs-express.png)

---

## 3. Concurrency Race-Condition Test (`npm run test:concurrency`)

20 parallel HTTP requests (`Promise.all`) were fired simultaneously against `/api/v1/search` for a single user with a strict bucket capacity of `5` (and near-zero refill rate) on **both** frameworks:

| Framework | Strategy | Allowed (`200`) | Rejected (`429`) | Burst Time | Outcome |
| :--- | :--- | :---: | :---: | :---: | :--- |
| **Fastify** | Naive `GET + INCR` | **7** | 13 | 13.65 ms | Race condition confirmed (+2 bypasses) |
| **Fastify** | Atomic Lua Token Bucket | **5** | 15 | 4.55 ms | Strictly enforced (`5/20`) |
| **Express** | Naive `GET + INCR` | **9** | 11 | 7.20 ms | Race condition confirmed (+4 bypasses) |
| **Express** | Atomic Lua Token Bucket | **5** | 15 | 4.67 ms | Strictly enforced (`5/20`) |

---

## 4. Script Eviction Recovery Test (`npm run test:noscript`)

- Executed `SCRIPT FLUSH` on Redis mid-traffic for both Fastify and Express services.
- **Observed Result:** **20 / 20** post-flush requests succeeded with `200 OK` (`0` dropped requests) on both frameworks, automatically reloading via `SCRIPT LOAD` and retrying `EVALSHA`.

![Concurrency and NOSCRIPT Proof](./docs/proofs/proof-concurrency-noscript.png)

---

## 5. Memory Footprint Benchmark — 1,000,000 Active Users (`MEMORY_BENCH_USERS=1000000 npm run bench:memory`)

Seeded **1,000,000 active user keys** into Redis for both strategies (`FLUSHDB` before each phase):
- **Sliding Window Log (`ZSET`):** 5 request entries + `PEXPIRE` per user (**5,000,000** ZSET members across `1,000,000` keys; seeded in `20.28 s`).
- **Token Bucket (`HASH`):** 2 fields (`tokens`, `last_refill`) + `PEXPIRE` per user (`1,000,000` HASH keys; seeded in `5.63 s`).

| Strategy | Active Keys | Total `used_memory` | `used_memory_dataset` | Avg `MEMORY USAGE` / Key |
| :--- | :---: | :---: | :---: | :---: |
| **Sliding Window Log (`ZSET`, 5 req/user)** | 1,000,000 | 345.40 MiB | 267.01 MiB | 296 B |
| **Token Bucket (`HASH`, `tokens` + `last_refill`)** | 1,000,000 | 147.09 MiB | 68.66 MiB | 104 B |

- **Dataset Memory Reduction Factor:** **3.89x smaller** (`267.01 MiB` → `68.66 MiB`, saving **198.35 MiB**)
- **Per-Key `MEMORY USAGE` Reduction Factor:** **2.85x smaller** (`296.0 B` → `104.0 B`)
- **Total `used_memory` Reduction Factor:** **2.35x smaller** (`345.40 MiB` → `147.09 MiB`, saving **198.31 MiB** total RAM)

![1M User Memory Benchmark Proof](./docs/proofs/proof-memory-1m.png)

---

## 6. 1,000,000-Request Sustained Load Benchmark (`GATEWAY_URL=http://127.0.0.1:3000 BENCH_AMOUNT=1000000 BENCH_CONNECTIONS=8 npm run bench:load`)

- **Total Requests:** `1,000,000` (`1,000,000` `2xx`, `0` non-2xx)
- **Average Throughput:** **15,625.4 req/s**
- **End-to-End HTTP Latency (`autocannon`):** `p50 = 0 ms`, `p90 = 0 ms`, `p99 = 0 ms`
- **Internal Rate-Limiter Execution Latency (100,000 samples):**
  - `Mean`: **0.1358 ms** | `p50`: **0.1198 ms** | `p95`: **0.2756 ms** | `p99`: **0.3575 ms** | `Max`: **1.2425 ms**
- **Redis Network Round-Trips / Request:** **1** (`EVALSHA` only)
- **Circuit Breaker State:** `CLOSED` (`0` fail-open bypasses across `1,000,000` requests)

![1M Request Load Benchmark Proof](./docs/proofs/proof-load-1m.png)

---

## 7. Chaos / Redis Outage Verification (`npm run test:chaos`)

Tested on both **Fastify** and **Express** via `docker pause drl-redis` followed by `docker unpause drl-redis`:

- **5 ms Hard Timeout Enforcement:** First 3 timeout requests tripped the circuit breaker in `~5.8 ms` (Fastify: `5.88/5.81/5.85 ms` when paused, Express: `5.87/5.82/5.80 ms`), allowing fail-open routes (`200 OK`) and rejecting fail-closed routes (`503` + `Retry-After: 5`).
- **Circuit `OPEN` Short-Circuiting:** Fail-open routes returned `200 OK` in `0.04`–`0.09 ms` limiter time; fail-closed routes returned `503` in `0.04`–`0.28 ms` limiter time.
- **Automatic Recovery:** After `docker unpause drl-redis` and `resetTimeoutMs` (`2500 ms`), both services transitioned `OPEN → HALF_OPEN → CLOSED`.

![Chaos Outage Proof](./docs/proofs/proof-chaos-outage.png)
