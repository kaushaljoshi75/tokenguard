# TokenGuard — Distributed Rate Limiter (Fastify & Express + Redis Lua Token Bucket)

![TokenGuard Cover](./docs/images/article-cover.png)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-22.x-339933.svg)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6.svg)](https://www.typescriptlang.org/)
[![Fastify](https://img.shields.io/badge/Fastify-5.x-000000.svg)](https://fastify.dev/)
[![Express](https://img.shields.io/badge/Express-5.x-404D59.svg)](https://expressjs.com/)
[![Redis](https://img.shields.io/badge/Redis-7.x-DC382D.svg)](https://redis.io/)

**TokenGuard** is a production-grade, distributed API rate limiter built with a **framework-agnostic core engine** (`RateLimiterEngine`) and **two independent HTTP services** for **Fastify** (`port 3000`) and **Express** (`port 3001`), backed by **Redis 7**, an **atomic Lua Token Bucket** (`EVALSHA` with `NOSCRIPT` recovery), a **5 ms fail-fast circuit breaker**, and **per-route Fail-Open / Fail-Closed degradation policies**.

Designed as an open-source reference repository following **SOLID principles**, so any developer using Fastify or Express can drop the adapter and core engine directly into an existing or new project.

---

## Key Highlights

- **Drop-In Support for Fastify & Express:** Framework-agnostic `RateLimiterEngine` (`src/core/`) paired with isolated adapters in `src/services/fastify/` and `src/services/express/`.
- **Zero Race Conditions:** Atomic Redis Lua script (`HMGET` → elapsed refill → `HSET` → `PEXPIRE`) executes in **1 Redis network round-trip** using Redis server `TIME` to eliminate gateway clock skew.
- **Self-Healing `EVALSHA` Caching:** Intercepts `NOSCRIPT` errors caused by `SCRIPT FLUSH` or script eviction, coalesces `SCRIPT LOAD`, and retries seamlessly without dropping requests.
- **3.89x Lower Redis Memory Footprint:** Stores only two fields (`tokens`, `last_refill`) in a Redis `HASH` (`104 B/key`) instead of storing per-request timestamps in a `ZSET` (`296 B/key` at 5 req/user) — saving **198.31 MiB** across **1,000,000 active users**.
- **Sub-Millisecond Overhead at Scale:**
  - **Fastify:** **15,625.4 req/s** across **1,000,000 requests** with **0.3575 ms p99** limiter overhead and **0** bypasses.
  - **Express:** **9,771.2 req/s** with **0.7786 ms p99** limiter overhead (both well under `< 2.0 ms`).
- **Fail-Fast Resilience:** `ioredis` configured with `commandTimeout: 5`, `enableOfflineQueue: false`, `maxRetriesPerRequest: 0`, and Primary/Master-only routing (`ROLE` verified on startup), wrapped in a `CLOSED → OPEN → HALF_OPEN` circuit breaker.

---

## Architecture

![System Architecture](./docs/images/architecture-diagram.png)

<details>
<summary>Interactive Mermaid Architecture Flow</summary>

```mermaid
flowchart TD
    C["Client Traffic (X-User-Id, X-RateLimit-Strategy)"] --> LB["Nginx Reverse Proxy (:8080, optional)"]
    LB -->|"/fastify/*"| F["Fastify API (:3000)"]
    LB -->|"/express/*"| E["Express API (:3001)"]
    F --> ENG["RateLimiterEngine (src/core/)"]
    E --> ENG
    ENG --> REG["IRateLimiterRegistry (TokenBucket | SlidingWindow | Naive)"]
    ENG --> CB["CircuitBreaker (5ms hard timeout)"]
    CB -->|"CLOSED / HALF_OPEN"| REDIS[("Redis 7 Primary / Master (:6379)")]
    CB -->|"Timeout / OPEN + fail-open"| FO["200 OK + Structured Warning Log"]
    CB -->|"Timeout / OPEN + fail-closed"| FC["503 Service Unavailable + Retry-After: 5"]
```

</details>

### SOLID Design Breakdown

| Principle | Implementation |
| :--- | :--- |
| **Single Responsibility** | Separate modules for [RateLimiterEngine](./src/core/rate-limiter.engine.ts), [LuaScriptLoader](./src/redis/lua-script.loader.ts), [PrimaryRedisClient](./src/redis/primary-redis.client.ts), [CircuitBreaker](./src/resilience/circuit-breaker.ts), [LimiterMetricsCollector](./src/metrics/limiter-metrics.ts), and framework adapters. |
| **Open / Closed** | [RateLimiterRegistry](./src/limiters/limiter.registry.ts) allows registering new rate-limiting strategies without editing `RateLimiterEngine`, Fastify, or Express middleware. |
| **Liskov Substitution** | `TokenBucketLimiter`, `SlidingWindowLimiter`, and `NaiveCounterLimiter` implement `IRateLimiter` interchangeably. |
| **Interface Segregation** | Fine-grained contracts in [interfaces.ts](./src/core/interfaces.ts) (`IRateLimiter`, `IRateLimiterEngine`, `ILuaScriptExecutor`, `ICircuitBreaker`, `IMetricsRecorder`, `IRedisRoundTripTracker`). |
| **Dependency Inversion** | Both Fastify (`createFastifyRateLimiterHook`) and Express (`createExpressRateLimiterMiddleware`) adapters depend exclusively on `IRateLimiterEngine`. |

---

## Project Structure

```text
tokenguard/
├── docs/
│   ├── images/                       # Technical architecture & benchmark diagrams
│   └── proofs/                       # Actual unit, concurrency, chaos & 1M-scale proof captures
├── scripts/                          # E2E concurrency, chaos, memory & load suites
├── src/
│   ├── index.ts                      # Barrel exports for plug-and-play integration
│   ├── config/gateway.config.ts      # Typed env configuration
│   ├── core/
│   │   ├── interfaces.ts             # Framework-agnostic SOLID contracts
│   │   ├── rate-limiter.engine.ts    # Core evaluation engine
│   │   └── runtime.ts                # Shared dependency composition root
│   ├── limiters/                     # TokenBucket, SlidingWindow, Naive + Registry
│   ├── metrics/limiter-metrics.ts    # Reservoir p50/p95/p99 tracker & counters
│   ├── redis/                        # PrimaryRedisClient, LuaScriptLoader & .lua scripts
│   ├── resilience/circuit-breaker.ts # 5ms hard-timeout state machine
│   └── services/
│       ├── fastify/                  # Standalone Fastify service & drop-in hook
│       └── express/                  # Standalone Express service & drop-in middleware
├── tests/                            # Unit & adapter test suites (node:test)
├── BENCHMARKS.md
├── CHANGELOG.md
├── CODE_OF_CONDUCT.md
├── CONTRIBUTING.md
├── SECURITY.md
├── Dockerfile
├── docker-compose.yml
└── nginx.conf
```

---

## Drop-In Integration Examples

### Option A: Fastify (`src/services/fastify/`)

```ts
import Fastify from 'fastify';
import {
  createFastifyRateLimiterHook,
  createRateLimiterRuntime,
} from './src/index.js';

const runtime = await createRateLimiterRuntime();
const app = Fastify();

app.get(
  '/api/v1/search',
  {
    preHandler: createFastifyRateLimiterHook(runtime.engine, {
      policy: 'fail-open', // or 'fail-closed'
      rule: { capacity: 100, refillRatePerMs: 0.01, windowMs: 10_000 },
      // Optional custom key extractor (e.g., JWT sub or API key):
      extractUserKey: (req) => (req.headers['x-api-key'] as string) ?? req.ip,
    }),
  },
  async () => ({ ok: true })
);

await app.listen({ port: 3000, host: '0.0.0.0' });
```

### Option B: Express (`src/services/express/`)

```ts
import express from 'express';
import {
  createExpressRateLimiterMiddleware,
  createRateLimiterRuntime,
} from './src/index.js';

const runtime = await createRateLimiterRuntime();
const app = express();

app.post(
  '/api/v1/auth/otp',
  createExpressRateLimiterMiddleware(runtime.engine, {
    policy: 'fail-closed', // returns 503 + Retry-After when Redis is down
    rule: { capacity: 5, refillRatePerMs: 0.0005, windowMs: 10_000 },
    extractUserKey: (req) => req.header('x-user-id') ?? req.ip ?? 'anonymous',
  }),
  (_req, res) => res.json({ ok: true })
);

app.listen(3001, '0.0.0.0');
```

---

## Quick Start (Docker Compose)

```bash
npm install
cp .env.example .env

# Start Redis 7 + Fastify Gateway (:3000) + Express Gateway (:3001)
docker compose up -d --build

# Optional: run Nginx reverse proxy (:8080 -> /fastify/* and /express/*)
docker compose --profile lb up -d

# Or run either service locally in dev mode
npm run dev:fastify   # http://127.0.0.1:3000
npm run dev:express   # http://127.0.0.1:3001
```

### Endpoints & Failure Policies (Shared Across Both Services)

Both the **Fastify API** (`http://127.0.0.1:3000`) and **Express API** (`http://127.0.0.1:3001`) expose the exact same contract, headers, and failure policies:

| Route | Failure Policy | Normal Exhausted | Redis Outage Behavior |
| :--- | :--- | :--- | :--- |
| `GET/POST /api/v1/search` | `fail-open` | `429 Too Many Requests` | `200 OK` (`X-RateLimit-Degraded`) + warning log |
| `GET/POST /api/v1/checkout` | `fail-open` | `429 Too Many Requests` | `200 OK` (`X-RateLimit-Degraded`) + warning log |
| `GET/POST /api/v1/auth/otp` | `fail-closed` | `429 Too Many Requests` | `503 Service Unavailable` + `Retry-After: 5` |
| `GET/POST /api/v1/ai/inference` | `fail-closed` | `429 Too Many Requests` | `503 Service Unavailable` + `Retry-After: 5` |
| `GET /health` | unthrottled | `200 OK` | `{ status: "ok", framework, circuitBreaker }` |
| `GET /internal/metrics` | unthrottled | `200 OK` | Latency percentiles, RTT/req, circuit state |
| `POST /internal/metrics/reset` | unthrottled | `200 OK` | Resets latency samples, counters & breaker |

---

## Fastify API & Express API Reference

### Fastify API (`http://127.0.0.1:3000`)

- **Entrypoint:** `src/services/fastify/fastify.server.ts` (`npm run dev:fastify` / `npm run start:fastify`)
- **Programmatic Factory:** `buildFastifyApp(overrides?)` in [fastify.app.ts](./src/services/fastify/fastify.app.ts)
- **Middleware Hook:** `createFastifyRateLimiterHook(engine, options)` in [fastify-rate-limiter.middleware.ts](./src/services/fastify/fastify-rate-limiter.middleware.ts)
  - `options.policy`: `'fail-open' | 'fail-closed'`
  - `options.rule`: `{ capacity, refillRatePerMs, windowMs }`
  - `options.defaultStrategy?`: `'token-bucket' | 'sliding-window' | 'naive'`
  - `options.extractUserKey?`: `(request: FastifyRequest) => string`

**Example Fastify API Request & Response:**

```bash
curl -i http://127.0.0.1:3000/api/v1/search \
  -H "x-user-id: user-42" \
  -H "x-ratelimit-strategy: token-bucket"
```

```json
{
  "ok": true,
  "framework": "fastify",
  "route": "/api/v1/search",
  "policy": "fail-open",
  "query": null
}
```

### Express API (`http://127.0.0.1:3001`)

- **Entrypoint:** `src/services/express/express.server.ts` (`npm run dev:express` / `npm run start:express`)
- **Programmatic Factory:** `buildExpressApp(overrides?)` in [express.app.ts](./src/services/express/express.app.ts)
- **Middleware Function:** `createExpressRateLimiterMiddleware(engine, options)` in [express-rate-limiter.middleware.ts](./src/services/express/express-rate-limiter.middleware.ts)
  - `options.policy`: `'fail-open' | 'fail-closed'`
  - `options.rule`: `{ capacity, refillRatePerMs, windowMs }`
  - `options.defaultStrategy?`: `'token-bucket' | 'sliding-window' | 'naive'`
  - `options.extractUserKey?`: `(req: Request) => string`
  - `options.logger?`: `{ warn(payload, message): void }`

**Example Express API Request & Response:**

```bash
curl -i http://127.0.0.1:3001/api/v1/auth/otp \
  -X POST \
  -H "x-user-id: user-42" \
  -H "x-ratelimit-strategy: token-bucket"
```

```json
{
  "ok": true,
  "framework": "express",
  "route": "/api/v1/auth/otp",
  "policy": "fail-closed",
  "query": null
}
```

### Shared Request & Response Headers

| Header | Direction | Description |
| :--- | :--- | :--- |
| `X-User-Id` | Request | User/tenant identifier used for rate-limit key partitioning (falls back to client IP) |
| `X-RateLimit-Strategy` | Request / Response | Strategy override (`token-bucket`, `sliding-window`, or `naive`) |
| `X-RateLimit-Remaining` | Response | Remaining tokens/requests in the current bucket or window |
| `X-RateLimit-Policy` | Response | Active degradation policy (`fail-open` or `fail-closed`) |
| `X-RateLimit-Latency-Ms` | Response | Internal rate-limiter execution time in milliseconds |
| `X-Redis-RoundTrips` | Response | Actual Redis network round-trips executed for the request (`1` in steady state) |
| `X-RateLimit-Degraded` | Response (on outage) | Failure classification (`timeout`, `circuit_open`, or `redis_error`) |
| `Retry-After` | Response (`429` / `503`) | Seconds until retry is permitted |

---

## Real-World Use Cases & Product Value

### Where This Can Be Used

| Product Domain | Recommended Policy | Why It Fits |
| :--- | :--- | :--- |
| **Auth, OTP & Password Reset** (`/auth/otp`, `/login`) | `fail-closed` | Blocks credential stuffing, brute-force, and SMS/OTP pumping even during partial cache degradation. |
| **AI / LLM Inference & Metered APIs** (`/ai/inference`) | `fail-closed` | Protects expensive GPU compute and third-party token budgets from unthrottled spikes. |
| **E-Commerce Search & Checkout** (`/search`, `/checkout`) | `fail-open` | Never sacrifices checkout revenue or catalog browsing if Redis experiences transient latency spikes. |
| **Multi-Tenant SaaS & Public APIs** | Per-route hybrid | Enforces plan-tier burst + sustained quotas via custom `extractUserKey` (`x-api-key` or JWT `sub`). |
| **Horizontally Scaled Microservices** | Shared Redis `TIME` | Eliminates drift across autoscaled Fastify/Express pods behind Nginx, Envoy, or Kubernetes Ingress. |

### Why Direct In-Code Integration Helps Production Products

- **Sub-Millisecond Latency Overhead:** `0.3575 ms` p99 on Fastify and `0.7786 ms` p99 on Express (`1` Redis RTT/req), avoiding an extra external proxy hop or third-party SaaS rate-limit API call.
- **3.89x Lower Redis Infrastructure Cost:** At **1,000,000 active users**, the `HASH` Token Bucket uses **68.66 MiB** dataset memory vs **267.01 MiB** for a 5-entry `ZSET` Sliding Window Log (**198.35 MiB saved**).
- **Zero Cascading Node.js Outages:** `enableOfflineQueue: false` + a `5 ms` hard circuit breaker prevents slow Redis calls from exhausting Node.js event-loop memory or connection pools.
- **Full Ownership & Customizability:** Copy [src/core/](./src/core/), [src/limiters/](./src/limiters/), [src/resilience/](./src/resilience/), and your chosen framework adapter directly into your codebase with zero vendor lock-in.

---

## Engineering Tradeoffs

| Decision | Benefit | Tradeoff / Consideration |
| :--- | :--- | :--- |
| **Token Bucket (`HASH`) vs Sliding Window (`ZSET`)** | `O(1)` memory (`104 B/key`), smooth burst handling, `3.89x` less dataset RAM. | Approximate sub-millisecond refill rather than an exact per-request timestamp audit log. |
| **Fail-Open vs Fail-Closed** | Protects revenue-critical flows (`fail-open`) while locking down sensitive endpoints (`fail-closed`). | `fail-open` temporarily allows unthrottled requests while Redis is down; `fail-closed` returns `503` until Redis recovers. |
| **Primary/Master-Only Redis Routing** | Guarantees linearizable atomic Lua counters with zero replication-lag bypasses. | Single Redis Primary throughput ceiling unless scaled horizontally with Redis Cluster hash tags (`rl:tb:{userId}`). |
| **Strict `5 ms` Timeout Bound** | Caps worst-case rate-limiter overhead so user latency stays predictable. | Tuned for co-located/VPC Redis; cross-region or high-RTT networks should raise `REDIS_COMMAND_TIMEOUT_MS` and `CIRCUIT_HARD_TIMEOUT_MS`. |
| **Fastify vs Express Service** | Fastify delivers `1.51x` higher throughput (`14,741` vs `9,771 req/s`) and lower p99 (`0.39 ms` vs `0.78 ms`). | Express remains widely adopted in legacy codebases; both share the exact same `RateLimiterEngine` and safety guarantees. |

---

## Rate-Limiting Algorithms & Resilience

### Token Bucket (`HASH` + Atomic Lua `EVALSHA`)

![Token Bucket Concept](./docs/images/token-bucket-concept.png)

### Circuit Breaker & Failure Policies (`5 ms` Hard Timeout)

![Circuit Breaker Flow](./docs/images/circuit-breaker-flow.png)

---

## Hardware & Environment Configuration

![Hardware & Runtime Environment](./docs/images/hardware-environment.png)

---

## Running Tests & Benchmarks

```bash
# Unit tests (core + Fastify + Express), TypeScript check, and Prettier check
npm test
npm run typecheck
npm run format:check

# Dual-framework E2E tests (runs against both Fastify & Express)
npm run test:concurrency
npm run test:noscript
npm run test:chaos

# Scale benchmarks (1,000,000 users & 1,000,000 requests)
MEMORY_BENCH_USERS=1000000 npm run bench:memory
GATEWAY_URL=http://127.0.0.1:3000 BENCH_AMOUNT=1000000 BENCH_CONNECTIONS=8 npm run bench:load
GATEWAY_URL=http://127.0.0.1:3001 BENCH_CONNECTIONS=8 npm run bench:load
```

---

## Verified Test & Benchmark Proofs

All benchmarks were executed on an **Apple M2 (8-core CPU, 16 GiB RAM, macOS 27.2.1)** with **Docker Desktop (`aarch64`, 4 vCPUs, 5.76 GiB RAM)** running `redis:7-alpine` and Node.js `v22.20.0`. See [BENCHMARKS.md](./BENCHMARKS.md) for the complete hardware & methodology report.

### Unit Tests & Framework Adapters (`13 / 13` Passed)
![Unit Test Proof](./docs/proofs/proof-unit-tests.png)

### Benchmark Overview
![Benchmark Overview](./docs/images/benchmark-overview.png)

### Fastify vs Express Side-by-Side Comparison
![Fastify vs Express Comparison](./docs/proofs/proof-fastify-vs-express.png)

### Concurrency Race Condition & `NOSCRIPT` Eviction Recovery
![Concurrency Chart](./docs/images/concurrency-chart.png)

![Concurrency and NOSCRIPT Proof](./docs/proofs/proof-concurrency-noscript.png)

### 1,000,000 Active Users — Memory Footprint (`3.89x` Dataset Reduction)
![Memory Benchmark Chart](./docs/images/memory-benchmark.png)

![1M User Memory Benchmark](./docs/proofs/proof-memory-1m.png)

### 1,000,000 Requests — Throughput & Latency (`0.3575 ms` p99)
![1M Request Load Benchmark](./docs/proofs/proof-load-1m.png)

### Chaos Outage Test (`docker pause` → 5 ms Timeout → Recovery)
![Chaos Outage Proof](./docs/proofs/proof-chaos-outage.png)

---

## Contributing, Security & Governance

Contributions are welcome! Please review [CONTRIBUTING.md](./CONTRIBUTING.md), [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md), [SECURITY.md](./SECURITY.md), and [CHANGELOG.md](./CHANGELOG.md).

| What You Want to Add | Where to Plug It In |
| :--- | :--- |
| **New Algorithm** (e.g., Leaky Bucket, Fixed Window) | Implement `IRateLimiter` in `src/limiters/` and register it in `RateLimiterRegistry` ([runtime.ts](./src/core/runtime.ts)). |
| **New HTTP Framework** (e.g., NestJS, Hono, Koa) | Call `runtime.engine.evaluate(...)` inside a thin adapter under `src/services/<framework>/`. |
| **Custom Key Partitioning** (Tenant, API Key, Route+IP) | Pass `extractUserKey` into `createFastifyRateLimiterHook` or `createExpressRateLimiterMiddleware`. |
| **Redis Cluster / Sentinel Support** | Extend [primary-redis.client.ts](./src/redis/primary-redis.client.ts) using hash-tagged keys (`rl:tb:{userKey}`). |
| **Prometheus / OpenTelemetry Export** | Read `runtime.getMetricsSnapshot()` or implement `IMetricsRecorder` ([interfaces.ts](./src/core/interfaces.ts)). |

---

## License

Licensed under the [MIT License](./LICENSE).
