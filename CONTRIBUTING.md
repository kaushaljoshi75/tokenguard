# Contributing to TokenGuard

Thank you for your interest in contributing! TokenGuard follows strict TypeScript conventions and SOLID design principles so new rate-limiting strategies, failure policies, and HTTP framework adapters can be added without modifying core evaluation logic.

## Development Setup

```bash
npm install
cp .env.example .env
docker compose up -d redis
npm test
```

## Architecture Conventions

- **Interfaces:** Define small, segregated contracts in `src/core/interfaces.ts`.
- **New Rate Limiter Strategy:** Implement `IRateLimiter` in `src/limiters/` and register it in `RateLimiterRegistry` inside `src/core/runtime.ts`.
- **Failure Policies & Outcomes:** Return normalized `RateLimitOutcome` variants from `RateLimiterEngine` (`src/core/rate-limiter.engine.ts`) and map them cleanly in framework adapters.
- **New Framework Adapter:** Implement a thin middleware/hook wrapping `IRateLimiterEngine` under `src/services/<framework>/`.
- **Code Style:** Run `npm run format:check` and `npm run typecheck` before opening a pull request.

## Verification Checklist

Before submitting changes, please verify:

```bash
npm run format:check
npm run typecheck
npm test
npm run test:concurrency
npm run test:noscript
npm run test:chaos
```
