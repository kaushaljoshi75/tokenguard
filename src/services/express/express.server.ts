import { buildExpressApp } from './express.app.js';

async function main(): Promise<void> {
  const port = Number(process.env.PORT ?? 3001);
  const ctx = await buildExpressApp({ port });

  const shutdown = async () => {
    await ctx.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  const address = await ctx.listen(port);
  console.log(`[Express] Rate-Limited API Gateway listening on ${address}`);
}

main().catch((err) => {
  console.error('Failed to start Express gateway:', err);
  process.exit(1);
});
