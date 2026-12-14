import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express, { type Express } from 'express';
import type { GatewayConfigOverrides } from '../../config/gateway.config.js';
import { createRateLimiterRuntime, type RateLimiterRuntime } from '../../core/runtime.js';
import type { ExpressRateLimitLogger } from './express-rate-limiter.middleware.js';
import { registerExpressRoutes } from './express.routes.js';

export interface ExpressGatewayContext {
  readonly framework: 'express';
  readonly app: Express;
  readonly runtime: RateLimiterRuntime;
  listen(port?: number, host?: string): Promise<string>;
  close(): Promise<void>;
}

/**
 * Builds an independent Express API Gateway service backed by the shared
 * distributed rate-limiter runtime.
 */
export async function buildExpressApp(
  overrides: GatewayConfigOverrides = {}
): Promise<ExpressGatewayContext> {
  const runtime = await createRateLimiterRuntime(overrides);
  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);

  const logger: ExpressRateLimitLogger | undefined =
    runtime.config.logLevel === 'silent' ? { warn: () => {} } : undefined;

  registerExpressRoutes(app, runtime, logger);

  let server: Server | null = null;

  return {
    framework: 'express',
    app,
    runtime,
    listen(port = Number(process.env.PORT ?? 3001), host = runtime.config.host) {
      return new Promise((resolve, reject) => {
        server = app.listen(port, host, () => {
          const addr = server?.address() as AddressInfo | null;
          if (!addr) {
            resolve(`http://${host}:${port}`);
            return;
          }
          const resolvedHost = addr.address === '::' ? '127.0.0.1' : addr.address;
          resolve(`http://${resolvedHost}:${addr.port}`);
        });
        server.once('error', reject);
      });
    },
    async close() {
      if (server) {
        await new Promise<void>((resolve, reject) => {
          server!.close((err) => (err ? reject(err) : resolve()));
        });
        server = null;
      }
      await runtime.close();
    },
  };
}
