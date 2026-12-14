import { buildFastifyApp } from './fastify.app.js';

async function main(): Promise<void> {
  const ctx = await buildFastifyApp();

  const shutdown = async () => {
    await ctx.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  const address = await ctx.listen();
  console.log(`[Fastify] Rate-Limited API Gateway listening on ${address}`);
}

main().catch((err) => {
  console.error('Failed to start Fastify gateway:', err);
  process.exit(1);
});
