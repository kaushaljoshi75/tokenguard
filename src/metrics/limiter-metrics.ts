import type { IMetricsRecorder, LatencySummary, LimiterCounters } from '../core/interfaces.js';

/**
 * Bounded reservoir latency sampler (up to 100k samples) computing exact
 * p50, p95, p99, mean, and max execution latencies in milliseconds.
 */
export class LatencyTracker {
  private samplesMs: number[] = [];

  constructor(private readonly maxSamples = 100_000) {}

  public record(ms: number): void {
    if (this.samplesMs.length >= this.maxSamples) {
      const idx = Math.floor(Math.random() * this.maxSamples);
      this.samplesMs[idx] = ms;
    } else {
      this.samplesMs.push(ms);
    }
  }

  public reset(): void {
    this.samplesMs = [];
  }

  public summary(): LatencySummary {
    const count = this.samplesMs.length;
    if (count === 0) {
      return { count: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
    }

    const sorted = [...this.samplesMs].sort((a, b) => a - b);
    const sum = sorted.reduce((acc, value) => acc + value, 0);
    const percentile = (p: number) => sorted[Math.min(count - 1, Math.floor(p * (count - 1)))];

    return {
      count,
      meanMs: Number((sum / count).toFixed(4)),
      p50Ms: Number(percentile(0.5).toFixed(4)),
      p95Ms: Number(percentile(0.95).toFixed(4)),
      p99Ms: Number(percentile(0.99).toFixed(4)),
      maxMs: Number(sorted[count - 1].toFixed(4)),
    };
  }
}

/**
 * Single-responsibility collector for rate-limiter throughput, failure-policy,
 * Redis round-trip, and latency metrics.
 */
export class LimiterMetricsCollector implements IMetricsRecorder {
  private readonly latency = new LatencyTracker();
  private totalRequests = 0;
  private allowedRequests = 0;
  private rateLimitedRequests = 0;
  private failOpenBypasses = 0;
  private failClosedRejections = 0;
  private redisRoundTripsOnLimiter = 0;

  public recordRequest(): void {
    this.totalRequests += 1;
  }

  public recordAllowed(elapsedMs: number, roundTrips: number): void {
    this.latency.record(elapsedMs);
    this.allowedRequests += 1;
    this.redisRoundTripsOnLimiter += roundTrips;
  }

  public recordRateLimited(elapsedMs: number, roundTrips: number): void {
    this.latency.record(elapsedMs);
    this.rateLimitedRequests += 1;
    this.redisRoundTripsOnLimiter += roundTrips;
  }

  public recordFailOpenBypass(elapsedMs: number, roundTrips: number): void {
    this.latency.record(elapsedMs);
    this.failOpenBypasses += 1;
    this.allowedRequests += 1;
    this.redisRoundTripsOnLimiter += roundTrips;
  }

  public recordFailClosedRejection(elapsedMs: number, roundTrips: number): void {
    this.latency.record(elapsedMs);
    this.failClosedRejections += 1;
    this.redisRoundTripsOnLimiter += roundTrips;
  }

  public getLatencySummary(): LatencySummary {
    return this.latency.summary();
  }

  public getCounters(): LimiterCounters {
    return {
      totalRequests: this.totalRequests,
      allowedRequests: this.allowedRequests,
      rateLimitedRequests: this.rateLimitedRequests,
      failOpenBypasses: this.failOpenBypasses,
      failClosedRejections: this.failClosedRejections,
      redisRoundTripsOnLimiter: this.redisRoundTripsOnLimiter,
    };
  }

  public reset(): void {
    this.latency.reset();
    this.totalRequests = 0;
    this.allowedRequests = 0;
    this.rateLimitedRequests = 0;
    this.failOpenBypasses = 0;
    this.failClosedRejections = 0;
    this.redisRoundTripsOnLimiter = 0;
  }
}
