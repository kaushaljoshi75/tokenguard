import Redis from 'ioredis';

const USER_COUNT = Number(process.env.MEMORY_BENCH_USERS ?? 100_000);
const REQUESTS_PER_USER_ZSET = 5;
const BATCH_SIZE = 5_000;

function parseInfoMemory(infoRaw: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const line of infoRaw.split('\r\n')) {
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf(':');
    if (idx > 0) {
      result[line.slice(0, idx)] = line.slice(idx + 1);
    }
  }
  return result;
}

async function sampleAvgMemoryUsage(
  redis: Redis,
  prefix: string,
  sampleSize = 200
): Promise<number> {
  const pipeline = redis.pipeline();
  for (let i = 0; i < sampleSize; i += 1) {
    pipeline.call('MEMORY', 'USAGE', `${prefix}:${i}`);
  }
  const results = await pipeline.exec();
  let sum = 0;
  let count = 0;
  for (const [err, val] of results ?? []) {
    if (!err && typeof val === 'number') {
      sum += val;
      count += 1;
    }
  }
  return count > 0 ? sum / count : 0;
}

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

async function main() {
  const redis = new Redis({
    host: process.env.REDIS_HOST ?? '127.0.0.1',
    port: Number(process.env.REDIS_PORT ?? 6379),
    commandTimeout: 30_000,
  });

  try {
    console.log(
      `\n=== Memory Footprint Benchmark (${USER_COUNT.toLocaleString()} active users) ===\n`
    );

    // 1. Seed 100,000 ZSET Sliding Window Log keys (5 requests/user)
    await redis.flushdb();
    const baseInfo = parseInfoMemory(await redis.info('memory'));
    const baselineDatasetBytes = Number(baseInfo.used_memory_dataset ?? 0);

    const now = Date.now();
    const zsetStart = performance.now();
    for (let offset = 0; offset < USER_COUNT; offset += BATCH_SIZE) {
      const pipeline = redis.pipeline();
      const limit = Math.min(offset + BATCH_SIZE, USER_COUNT);
      for (let i = offset; i < limit; i += 1) {
        const key = `rl:sw:user:${i}`;
        for (let r = 0; r < REQUESTS_PER_USER_ZSET; r += 1) {
          const ts = now + r;
          // Realistic member ID matching SlidingWindowLimiter (`${ts}:${uuid}`)
          pipeline.zadd(key, ts, `${ts}:req-${i}-${r}-a1b2c3d4`);
        }
        pipeline.pexpire(key, 60_000);
      }
      await pipeline.exec();
    }
    const zsetSeedMs = performance.now() - zsetStart;

    const zsetInfo = parseInfoMemory(await redis.info('memory'));
    const zsetUsedBytes = Number(zsetInfo.used_memory);
    const zsetDatasetBytes = Number(zsetInfo.used_memory_dataset) - baselineDatasetBytes;
    const zsetAvgKeyBytes = await sampleAvgMemoryUsage(redis, 'rl:sw:user');
    const zsetDbSize = await redis.dbsize();

    console.log(
      `Seeded ${zsetDbSize.toLocaleString()} ZSET keys (5 entries/user) in ${(zsetSeedMs / 1000).toFixed(2)}s`
    );

    // 2. Seed 100,000 HASH Token Bucket keys
    await redis.flushdb();
    const tbBaseInfo = parseInfoMemory(await redis.info('memory'));
    const tbBaselineDatasetBytes = Number(tbBaseInfo.used_memory_dataset ?? 0);

    const tbStart = performance.now();
    for (let offset = 0; offset < USER_COUNT; offset += BATCH_SIZE) {
      const pipeline = redis.pipeline();
      const limit = Math.min(offset + BATCH_SIZE, USER_COUNT);
      for (let i = offset; i < limit; i += 1) {
        const key = `rl:tb:user:${i}`;
        pipeline.hset(key, 'tokens', '5.000000', 'last_refill', String(now));
        pipeline.pexpire(key, 60_000);
      }
      await pipeline.exec();
    }
    const tbSeedMs = performance.now() - tbStart;

    const tbInfo = parseInfoMemory(await redis.info('memory'));
    const tbUsedBytes = Number(tbInfo.used_memory);
    const tbDatasetBytes = Number(tbInfo.used_memory_dataset) - tbBaselineDatasetBytes;
    const tbAvgKeyBytes = await sampleAvgMemoryUsage(redis, 'rl:tb:user');
    const tbDbSize = await redis.dbsize();

    console.log(
      `Seeded ${tbDbSize.toLocaleString()} HASH keys (2 fields/user) in ${(tbSeedMs / 1000).toFixed(2)}s\n`
    );

    const datasetReduction = zsetDatasetBytes / tbDatasetBytes;
    const perKeyReduction = zsetAvgKeyBytes / tbAvgKeyBytes;
    const totalUsedReduction = zsetUsedBytes / tbUsedBytes;

    console.table([
      {
        Strategy: 'Sliding Window Log (ZSET, 5 req/user)',
        Keys: zsetDbSize,
        UsedMemory: formatMiB(zsetUsedBytes),
        DatasetMemory: formatMiB(zsetDatasetBytes),
        AvgBytesPerKey: Number(zsetAvgKeyBytes.toFixed(1)),
      },
      {
        Strategy: 'Token Bucket (HASH, tokens+last_refill)',
        Keys: tbDbSize,
        UsedMemory: formatMiB(tbUsedBytes),
        DatasetMemory: formatMiB(tbDatasetBytes),
        AvgBytesPerKey: Number(tbAvgKeyBytes.toFixed(1)),
      },
    ]);

    console.log(
      `Memory Reduction Factor (Dataset): ${datasetReduction.toFixed(2)}x smaller (${formatMiB(zsetDatasetBytes)} -> ${formatMiB(tbDatasetBytes)})`
    );
    console.log(
      `Memory Reduction Factor (Per-Key MEMORY USAGE): ${perKeyReduction.toFixed(2)}x smaller (${zsetAvgKeyBytes.toFixed(1)} B -> ${tbAvgKeyBytes.toFixed(1)} B)`
    );
    console.log(
      `Memory Reduction Factor (Total used_memory): ${totalUsedReduction.toFixed(2)}x smaller\n`
    );

    await redis.flushdb();
  } finally {
    await redis.quit();
  }
}

main().catch((err) => {
  console.error('Memory benchmark failed:', err);
  process.exit(1);
});
