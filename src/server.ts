import { buildExpressApp } from './services/express/express.app.js';
import { buildFastifyApp } from './services/fastify/fastify.app.js';

const service = (process.env.SERVICE ?? 'fastify').toLowerCase();

async function main(): Promise<void> {
  const ctx = service === 'express' ? await buildExpressApp() : await buildFastifyApp();

  const shutdown = async () => {
    await ctx.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  const address = await ctx.listen();
  console.log(`[${ctx.framework.toUpperCase()}] Rate-Limited API Gateway listening on ${address}`);
}

main().catch((err) => {
  console.error(`Failed to start ${service} gateway:`, err);
  process.exit(1);
});
