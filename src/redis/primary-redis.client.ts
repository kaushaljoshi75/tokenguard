import { AsyncLocalStorage } from 'node:async_hooks';
import Redis, { type RedisOptions } from 'ioredis';
import type { GatewayConfig } from '../config/gateway.config.js';
import type { IRedisRoundTripTracker } from '../core/interfaces.js';

interface RoundTripContext {
  roundTrips: number;
}

/**
 * Fail-fast Redis client routed exclusively to the Primary/Master node.
 * Enforces strict 5ms command timeouts and disables the offline queue so
 * requests never pile up in Node.js memory during a Redis outage.
 */
export class PrimaryRedisClient implements IRedisRoundTripTracker {
  public readonly client: Redis;
  private readonly roundTripStorage = new AsyncLocalStorage<RoundTripContext>();
  private readonly connectTimeoutMs: number;
  private totalCommands = 0;

  constructor(
    redisConfig: GatewayConfig['redis'],
    options: { overrideCommandTimeoutMs?: number } = {}
  ) {
    this.connectTimeoutMs = redisConfig.connectTimeoutMs;
    const commandTimeout = options.overrideCommandTimeoutMs ?? redisConfig.commandTimeoutMs;

    const redisOptions: RedisOptions = {
      host: redisConfig.host,
      port: redisConfig.port,
      password: redisConfig.password,
      // Route exclusively to primary/master; disallow replica reads for strong consistency
      role: 'master',
      readOnly: false,
      // Fail-fast limits
      commandTimeout,
      connectTimeout: redisConfig.connectTimeoutMs,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      enableReadyCheck: true,
      lazyConnect: false,
      retryStrategy(attempt: number) {
        return Math.min(attempt * 100, 1000);
      },
    };

    this.client = new Redis(redisOptions);

    // Suppress unhandled EventEmitter errors during outage/chaos scenarios;
    // active command promises still reject and trigger the circuit breaker.
    this.client.on('error', () => {});

    this.instrumentSendCommand();
  }

  private instrumentSendCommand(): void {
    const internalClient = this.client as unknown as {
      sendCommand: (command: { name?: string }, stream?: unknown) => unknown;
    };
    const originalSendCommand = internalClient.sendCommand.bind(this.client);

    internalClient.sendCommand = (command, stream) => {
      const cmdName = command.name?.toLowerCase() ?? '';
      if (cmdName !== 'info' && cmdName !== 'client' && cmdName !== 'auth' && cmdName !== 'hello') {
        this.totalCommands += 1;
        const ctx = this.roundTripStorage.getStore();
        if (ctx) {
          ctx.roundTrips += 1;
        }
      }
      return originalSendCommand(command, stream);
    };
  }

  /**
   * Waits for the initial socket handshake (since enableOfflineQueue is false)
   * and verifies via ROLE that the target node is a Redis Primary/Master.
   */
  public async verifyPrimaryRole(): Promise<void> {
    await this.waitUntilReady();
    const reply = (await this.client.call('ROLE')) as unknown[];
    const role = Array.isArray(reply) ? String(reply[0]) : 'unknown';
    if (role !== 'master') {
      throw new Error(
        `Expected Redis Primary/Master node, but connected node reported role="${role}"`
      );
    }
  }

  private waitUntilReady(): Promise<void> {
    if (this.client.status === 'ready') {
      return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Redis connection timed out after ${this.connectTimeoutMs}ms`));
      }, this.connectTimeoutMs);

      const onReady = () => {
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        cleanup();
        reject(err);
      };
      const cleanup = () => {
        clearTimeout(timer);
        this.client.off('ready', onReady);
        this.client.off('error', onError);
      };

      this.client.once('ready', onReady);
      this.client.once('error', onError);
    });
  }

  public async runWithTracking<T>(
    fn: () => Promise<T>
  ): Promise<{ result: T; roundTrips: number }> {
    const context: RoundTripContext = { roundTrips: 0 };
    const result = await this.roundTripStorage.run(context, fn);
    return { result, roundTrips: context.roundTrips };
  }

  public getCurrentRoundTrips(): number {
    return this.roundTripStorage.getStore()?.roundTrips ?? 0;
  }

  public getTotalCommands(): number {
    return this.totalCommands;
  }

  public resetTotalCommands(): void {
    this.totalCommands = 0;
  }

  public async close(): Promise<void> {
    this.client.disconnect(false);
  }
}
