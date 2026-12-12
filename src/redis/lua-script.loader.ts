import fs from 'node:fs';
import type Redis from 'ioredis';
import type { ILuaScriptExecutor } from '../core/interfaces.js';

/**
 * Loads a Lua script from disk, caches its SHA1 digest, and transparently
 * recovers from Redis SCRIPT FLUSH / cache eviction by intercepting NOSCRIPT
 * errors, reloading via SCRIPT LOAD, and retrying EVALSHA once.
 */
export class LuaScriptLoader implements ILuaScriptExecutor {
  private readonly scriptSource: string;
  private cachedSha: string | null = null;
  private inFlightLoad: Promise<string> | null = null;
  private noscriptReloadCount = 0;

  constructor(
    private readonly redis: Pick<Redis, 'script' | 'evalsha'>,
    scriptFilePath: string
  ) {
    this.scriptSource = fs.readFileSync(scriptFilePath, 'utf8');
  }

  public async load(): Promise<string> {
    // Coalesce concurrent SCRIPT LOAD calls so a burst after SCRIPT FLUSH
    // issues a single reload instead of N redundant loads.
    if (!this.inFlightLoad) {
      this.inFlightLoad = (this.redis.script('LOAD', this.scriptSource) as Promise<string>)
        .then((sha) => {
          this.cachedSha = sha;
          return sha;
        })
        .finally(() => {
          this.inFlightLoad = null;
        });
    }
    return this.inFlightLoad;
  }

  public async evalSha<TResult>(keys: string[], args: Array<string | number>): Promise<TResult> {
    const sha = this.cachedSha ?? (await this.load());

    try {
      return (await this.redis.evalsha(sha, keys.length, ...keys, ...args)) as TResult;
    } catch (err) {
      if (err instanceof Error && err.message.includes('NOSCRIPT')) {
        this.noscriptReloadCount += 1;
        this.cachedSha = null;
        const reloadedSha = await this.load();
        return (await this.redis.evalsha(reloadedSha, keys.length, ...keys, ...args)) as TResult;
      }
      throw err;
    }
  }

  public getNoscriptReloadCount(): number {
    return this.noscriptReloadCount;
  }

  public resetNoscriptReloadCount(): void {
    this.noscriptReloadCount = 0;
  }
}
