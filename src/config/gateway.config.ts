export interface GatewayConfig {
  readonly port: number;
  readonly host: string;
  readonly logLevel: string;
  readonly redis: {
    readonly host: string;
    readonly port: number;
    readonly password?: string;
    readonly commandTimeoutMs: number;
    readonly connectTimeoutMs: number;
  };
  readonly rateLimit: {
    readonly defaultCapacity: number;
    readonly defaultRefillRatePerMs: number;
    readonly defaultWindowMs: number;
  };
  readonly circuitBreaker: {
    readonly hardTimeoutMs: number;
    readonly failureThreshold: number;
    readonly resetTimeoutMs: number;
  };
}

export interface GatewayConfigOverrides {
  port?: number;
  host?: string;
  logLevel?: string;
  redis?: Partial<GatewayConfig['redis']>;
  rateLimit?: Partial<GatewayConfig['rateLimit']>;
  circuitBreaker?: Partial<GatewayConfig['circuitBreaker']>;
}

/**
 * Loads typed gateway configuration from environment variables with optional
 * programmatic overrides for testing and benchmarking.
 */
export function loadGatewayConfig(overrides: GatewayConfigOverrides = {}): GatewayConfig {
  const defaultCapacity =
    overrides.rateLimit?.defaultCapacity ?? Number(process.env.RATE_LIMIT_CAPACITY ?? 100);
  const defaultWindowMs =
    overrides.rateLimit?.defaultWindowMs ?? Number(process.env.RATE_LIMIT_WINDOW_MS ?? 10_000);
  const defaultRefillRatePerMs =
    overrides.rateLimit?.defaultRefillRatePerMs ??
    Number(process.env.RATE_LIMIT_REFILL_PER_MS ?? defaultCapacity / defaultWindowMs);

  return {
    port: overrides.port ?? Number(process.env.PORT ?? 3000),
    host: overrides.host ?? process.env.HOST ?? '0.0.0.0',
    logLevel: overrides.logLevel ?? process.env.LOG_LEVEL ?? 'warn',
    redis: {
      host: overrides.redis?.host ?? process.env.REDIS_HOST ?? '127.0.0.1',
      port: overrides.redis?.port ?? Number(process.env.REDIS_PORT ?? 6379),
      password: overrides.redis?.password ?? process.env.REDIS_PASSWORD,
      commandTimeoutMs:
        overrides.redis?.commandTimeoutMs ?? Number(process.env.REDIS_COMMAND_TIMEOUT_MS ?? 5),
      connectTimeoutMs:
        overrides.redis?.connectTimeoutMs ?? Number(process.env.REDIS_CONNECT_TIMEOUT_MS ?? 2000),
    },
    rateLimit: {
      defaultCapacity,
      defaultRefillRatePerMs,
      defaultWindowMs,
    },
    circuitBreaker: {
      hardTimeoutMs:
        overrides.circuitBreaker?.hardTimeoutMs ?? Number(process.env.CIRCUIT_HARD_TIMEOUT_MS ?? 5),
      failureThreshold:
        overrides.circuitBreaker?.failureThreshold ??
        Number(process.env.CIRCUIT_FAILURE_THRESHOLD ?? 5),
      resetTimeoutMs:
        overrides.circuitBreaker?.resetTimeoutMs ??
        Number(process.env.CIRCUIT_RESET_TIMEOUT_MS ?? 3000),
    },
  };
}
