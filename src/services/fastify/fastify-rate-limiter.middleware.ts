import type { FastifyReply, FastifyRequest } from 'fastify';
import type {
  FailurePolicy,
  IRateLimiterEngine,
  RateLimitRule,
  StrategyName,
} from '../../core/interfaces.js';

export interface FastifyRateLimitOptions {
  readonly policy: FailurePolicy;
  readonly defaultStrategy?: StrategyName;
  readonly rule: RateLimitRule;
  readonly extractUserKey?: (request: FastifyRequest) => string;
}

/**
 * Drop-in Fastify `preHandler` adapter wrapping the framework-agnostic
 * IRateLimiterEngine. Suitable for copying directly into any Fastify service.
 */
export function createFastifyRateLimiterHook(
  engine: IRateLimiterEngine,
  options: FastifyRateLimitOptions
) {
  return async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const requestedStrategy = request.headers['x-ratelimit-strategy'];
    const userIdHeader = request.headers['x-user-id'];
    const userKey = options.extractUserKey
      ? options.extractUserKey(request)
      : (typeof userIdHeader === 'string' && userIdHeader.trim()) || request.ip || 'anonymous';

    const outcome = await engine.evaluate({
      userKey,
      requestedStrategy: typeof requestedStrategy === 'string' ? requestedStrategy : undefined,
      defaultStrategy: options.defaultStrategy,
      policy: options.policy,
      rule: options.rule,
    });

    reply.header('X-RateLimit-Policy', outcome.policy);
    reply.header('X-RateLimit-Latency-Ms', outcome.elapsedMs.toFixed(3));
    reply.header('X-Redis-RoundTrips', String(outcome.roundTrips));

    switch (outcome.kind) {
      case 'allowed':
        reply.header('X-RateLimit-Strategy', outcome.strategy);
        reply.header('X-RateLimit-Remaining', String(outcome.remaining));
        return;

      case 'rate_limited':
        reply.header('X-RateLimit-Strategy', outcome.strategy);
        reply.header('X-RateLimit-Remaining', String(outcome.remaining));
        reply.header('Retry-After', String(outcome.retryAfterSeconds));
        reply.code(429).send({
          error: 'Too Many Requests',
          strategy: outcome.strategy,
          retryAfterMs: outcome.retryAfterMs,
        });
        return;

      case 'fail_open_bypass':
        reply.header('X-RateLimit-Degraded', outcome.reason);
        request.log.warn(
          {
            event: 'rate_limit_fail_open',
            framework: 'fastify',
            route: request.url,
            userKey,
            reason: outcome.reason,
            elapsedMs: Number(outcome.elapsedMs.toFixed(3)),
            circuitState: outcome.circuitState,
            error: outcome.errorMessage,
          },
          'Rate limiter degraded; allowing request via fail-open policy'
        );
        return;

      case 'fail_closed_reject':
        reply.header('X-RateLimit-Degraded', outcome.reason);
        reply.header('Retry-After', String(outcome.retryAfterSeconds));
        request.log.warn(
          {
            event: 'rate_limit_fail_closed',
            framework: 'fastify',
            route: request.url,
            userKey,
            reason: outcome.reason,
            elapsedMs: Number(outcome.elapsedMs.toFixed(3)),
            circuitState: outcome.circuitState,
            error: outcome.errorMessage,
          },
          'Rate limiter unavailable; rejecting request via fail-closed policy'
        );
        reply.code(503).send({
          error: 'Service Unavailable',
          policy: outcome.policy,
          reason: outcome.reason,
        });
        return;
    }
  };
}
