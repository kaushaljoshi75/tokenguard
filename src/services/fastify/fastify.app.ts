import Fastify, { type FastifyInstance } from 'fastify';
import type { GatewayConfigOverrides } from '../../config/gateway.config.js';
import { createRateLimiterRuntime, type RateLimiterRuntime } from '../../core/runtime.js';
import { registerFastifyRoutes } from './fastify.routes.js';

export interface FastifyGatewayContext {
  readonly framework: 'fastify';
  readonly app: FastifyInstance;
  readonly runtime: RateLimiterRuntime;
  listen(port?: number, host?: string): Promise<string>;
  close(): Promise<void>;
}

/**
 * Builds an independent Fastify API Gateway service backed by the shared
 * distributed rate-limiter runtime.
 */
export async function buildFastifyApp(
  overrides: GatewayConfigOverrides = {}
): Promise<FastifyGatewayContext> {
  const runtime = await createRateLimiterRuntime(overrides);

  const app = Fastify({
    logger: {
      level: runtime.config.logLevel,
    },
  });

  registerFastifyRoutes(app, runtime);

  app.addHook('onClose', async () => {
    await runtime.close();
  });

  return {
    framework: 'fastify',
    app,
    runtime,
    listen(port = runtime.config.port, host = runtime.config.host) {
      return app.listen({ port, host });
    },
    async close() {
      await app.close();
    },
  };
}
