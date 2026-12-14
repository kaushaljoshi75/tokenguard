import type { NextFunction, Request, RequestHandler, Response } from 'express';
import type {
  FailurePolicy,
  IRateLimiterEngine,
  RateLimitRule,
  StrategyName,
} from '../../core/interfaces.js';

export interface ExpressRateLimitLogger {
  warn(payload: Record<string, unknown>, message: string): void;
}

export interface ExpressRateLimitOptions {
  readonly policy: FailurePolicy;
  readonly defaultStrategy?: StrategyName;
  readonly rule: RateLimitRule;
  readonly extractUserKey?: (req: Request) => string;
  readonly logger?: ExpressRateLimitLogger;
}

const defaultExpressLogger: ExpressRateLimitLogger = {
  warn(payload, message) {
    console.warn(JSON.stringify({ level: 'warn', time: Date.now(), ...payload, msg: message }));
  },
};

/**
 * Drop-in Express middleware adapter wrapping the framework-agnostic
 * IRateLimiterEngine. Suitable for mounting directly onto any Express router or app.
 */
export function createExpressRateLimiterMiddleware(
  engine: IRateLimiterEngine,
  options: ExpressRateLimitOptions
): RequestHandler {
  const logger = options.logger ?? defaultExpressLogger;

  return (req: Request, res: Response, next: NextFunction): void => {
    const requestedStrategy = req.header('x-ratelimit-strategy');
    const userIdHeader = req.header('x-user-id');
    const userKey = options.extractUserKey
      ? options.extractUserKey(req)
      : (userIdHeader && userIdHeader.trim()) || req.ip || 'anonymous';

    void engine
      .evaluate({
        userKey,
        requestedStrategy,
        defaultStrategy: options.defaultStrategy,
        policy: options.policy,
        rule: options.rule,
      })
      .then((outcome) => {
        res.setHeader('X-RateLimit-Policy', outcome.policy);
        res.setHeader('X-RateLimit-Latency-Ms', outcome.elapsedMs.toFixed(3));
        res.setHeader('X-Redis-RoundTrips', String(outcome.roundTrips));

        switch (outcome.kind) {
          case 'allowed':
            res.setHeader('X-RateLimit-Strategy', outcome.strategy);
            res.setHeader('X-RateLimit-Remaining', String(outcome.remaining));
            next();
            return;

          case 'rate_limited':
            res.setHeader('X-RateLimit-Strategy', outcome.strategy);
            res.setHeader('X-RateLimit-Remaining', String(outcome.remaining));
            res.setHeader('Retry-After', String(outcome.retryAfterSeconds));
            res.status(429).json({
              error: 'Too Many Requests',
              strategy: outcome.strategy,
              retryAfterMs: outcome.retryAfterMs,
            });
            return;

          case 'fail_open_bypass':
            res.setHeader('X-RateLimit-Degraded', outcome.reason);
            logger.warn(
              {
                event: 'rate_limit_fail_open',
                framework: 'express',
                route: req.originalUrl,
                userKey,
                reason: outcome.reason,
                elapsedMs: Number(outcome.elapsedMs.toFixed(3)),
                circuitState: outcome.circuitState,
                error: outcome.errorMessage,
              },
              'Rate limiter degraded; allowing request via fail-open policy'
            );
            next();
            return;

          case 'fail_closed_reject':
            res.setHeader('X-RateLimit-Degraded', outcome.reason);
            res.setHeader('Retry-After', String(outcome.retryAfterSeconds));
            logger.warn(
              {
                event: 'rate_limit_fail_closed',
                framework: 'express',
                route: req.originalUrl,
                userKey,
                reason: outcome.reason,
                elapsedMs: Number(outcome.elapsedMs.toFixed(3)),
                circuitState: outcome.circuitState,
                error: outcome.errorMessage,
              },
              'Rate limiter unavailable; rejecting request via fail-closed policy'
            );
            res.status(503).json({
              error: 'Service Unavailable',
              policy: outcome.policy,
              reason: outcome.reason,
            });
            return;
        }
      })
      .catch(next);
  };
}
