import type { Express, Request, Response } from 'express';
import type { FailurePolicy } from '../../core/interfaces.js';
import type { RateLimiterRuntime } from '../../core/runtime.js';
import {
  createExpressRateLimiterMiddleware,
  type ExpressRateLimitLogger,
} from './express-rate-limiter.middleware.js';

interface RouteSpec {
  readonly url: string;
  readonly policy: FailurePolicy;
}

const PROTECTED_ROUTES: readonly RouteSpec[] = [
  { url: '/api/v1/search', policy: 'fail-open' },
  { url: '/api/v1/checkout', policy: 'fail-open' },
  { url: '/api/v1/auth/otp', policy: 'fail-closed' },
  { url: '/api/v1/ai/inference', policy: 'fail-closed' },
];

/**
 * Registers health, internal metrics, and rate-limited API routes on an Express app.
 */
export function registerExpressRoutes(
  app: Express,
  runtime: RateLimiterRuntime,
  logger?: ExpressRateLimitLogger
): void {
  app.get('/health', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      framework: 'express',
      circuitBreaker: runtime.circuitBreaker.getSnapshot(),
    });
  });

  app.get('/internal/metrics', (_req: Request, res: Response) => {
    res.json({
      framework: 'express',
      ...runtime.getMetricsSnapshot(),
    });
  });

  app.post('/internal/metrics/reset', (_req: Request, res: Response) => {
    runtime.resetMetrics();
    res.json({ reset: true });
  });

  for (const spec of PROTECTED_ROUTES) {
    const limiterMiddleware = createExpressRateLimiterMiddleware(runtime.engine, {
      policy: spec.policy,
      rule: runtime.defaultRule,
      logger,
    });

    app.all(spec.url, limiterMiddleware, (req: Request, res: Response) => {
      res.json({
        ok: true,
        framework: 'express',
        route: spec.url,
        policy: spec.policy,
        query: req.query?.q ?? null,
      });
    });
  }
}
