import { sleep } from "@flare-cd/core";

/** Client-side throttling shared by all requests made with one API token. */
export interface RateLimiter {
  acquire(signal?: AbortSignal): Promise<void>;
  /** Pauses all callers, e.g. after the API answered 429 with Retry-After. */
  pause(ms: number): void;
}

export interface TokenBucketOptions {
  /** Maximum burst size. */
  capacity: number;
  /** Tokens added per second. */
  refillPerSecond: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/**
 * Token bucket shared by every client that uses the same API token. The
 * Cloudflare global limit is 1200 requests per 5 minutes per user, so the
 * default (capacity 100, 3.5 req/s) keeps a steady state below it.
 */
export class TokenBucket implements RateLimiter {
  readonly #capacity: number;
  readonly #refillPerMs: number;
  readonly #now: () => number;
  readonly #sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  #tokens: number;
  #updatedAt: number;
  #pausedUntil = 0;

  constructor(options: TokenBucketOptions) {
    this.#capacity = options.capacity;
    this.#refillPerMs = options.refillPerSecond / 1000;
    this.#now = options.now ?? (() => Date.now());
    this.#sleep = options.sleep ?? sleep;
    this.#tokens = options.capacity;
    this.#updatedAt = this.#now();
  }

  #refill(): void {
    const now = this.#now();
    this.#tokens = Math.min(
      this.#capacity,
      this.#tokens + (now - this.#updatedAt) * this.#refillPerMs,
    );
    this.#updatedAt = now;
  }

  async acquire(signal?: AbortSignal): Promise<void> {
    for (;;) {
      const pause = this.#pausedUntil - this.#now();
      if (pause > 0) {
        await this.#sleep(pause, signal);
        continue;
      }
      this.#refill();
      if (this.#tokens >= 1) {
        this.#tokens -= 1;
        return;
      }
      await this.#sleep(Math.ceil((1 - this.#tokens) / this.#refillPerMs), signal);
    }
  }

  pause(ms: number): void {
    this.#pausedUntil = Math.max(this.#pausedUntil, this.#now() + ms);
  }
}

export function defaultRateLimiter(): TokenBucket {
  return new TokenBucket({ capacity: 100, refillPerSecond: 3.5 });
}
