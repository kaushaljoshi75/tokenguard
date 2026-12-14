import type { FastifyInstance } from 'fastify';
import type { FailurePolicy } from '../../core/interfaces.js';
import type { RateLimiterRuntime } from '../../core/runtime.js';
import { createFastifyRateLimiterHook } from './fastify-rate-limiter.middleware.js';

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
 * Registers health, internal metrics, and rate-limited API routes on a Fastify instance.
 */
export function registerFastifyRoutes(app: FastifyInstance, runtime: RateLimiterRuntime): void {
  app.get('/health', async () => ({
    status: 'ok',
    framework: 'fastify',
    circuitBreaker: runtime.circuitBreaker.getSnapshot(),
  }));

  app.get('/internal/metrics', async () => ({
    framework: 'fastify',
    ...runtime.getMetricsSnapshot(),
  }));

  app.post('/internal/metrics/reset', async () => {
    runtime.resetMetrics();
    return { reset: true };
  });

  for (const spec of PROTECTED_ROUTES) {
    app.route({
      method: ['GET', 'POST'],
      url: spec.url,
      preHandler: createFastifyRateLimiterHook(runtime.engine, {
        policy: spec.policy,
        rule: runtime.defaultRule,
      }),
      handler: async (request) => ({
        ok: true,
        framework: 'fastify',
        route: spec.url,
        policy: spec.policy,
        query: (request.query as Record<string, unknown>)?.q ?? null,
      }),
    });
  }
}
