export interface WorkQueueOptions {
  /** Maximum keys processed at the same time (at least 1). */
  concurrency: number;
  worker: (key: string) => Promise<void>;
  /** Called when `worker` rejects; the key is not retried automatically. */
  onError: (key: string, error: unknown) => void;
}

/**
 * Deduplicating work queue: a key that is enqueued while already pending runs
 * once; a key enqueued while running is re-run once after the current run.
 * The same key is never processed concurrently.
 */
export class WorkQueue {
  readonly #pending = new Set<string>();
  readonly #running = new Set<string>();
  readonly #dirty = new Set<string>();
  readonly #concurrency: number;
  readonly #worker: (key: string) => Promise<void>;
  readonly #onError: (key: string, error: unknown) => void;
  readonly #idleWaiters: (() => void)[] = [];
  #stopped = false;

  constructor(options: WorkQueueOptions) {
    this.#concurrency = Math.max(1, Math.floor(options.concurrency) || 1);
    this.#worker = options.worker;
    this.#onError = options.onError;
  }

  /** Schedules `key`; ignored after `stop()`. */
  add(key: string): void {
    if (this.#stopped) return;
    if (this.#running.has(key)) {
      this.#dirty.add(key);
      return;
    }
    this.#pending.add(key);
    this.#pump();
  }

  /** Keys waiting or running. */
  get size(): number {
    return this.#pending.size + this.#running.size;
  }

  /** Drops pending keys and refuses new ones; running keys finish normally. */
  stop(): void {
    this.#stopped = true;
    this.#pending.clear();
    this.#dirty.clear();
    this.#pump();
  }

  /** Resolves when nothing is pending or running. */
  idle(): Promise<void> {
    if (this.size === 0) return Promise.resolve();
    return new Promise((resolve) => this.#idleWaiters.push(resolve));
  }

  #pump(): void {
    for (const key of this.#pending) {
      if (this.#running.size >= this.#concurrency) break;
      this.#pending.delete(key);
      this.#running.add(key);
      void this.#run(key);
    }
    if (this.size === 0) for (const resolve of this.#idleWaiters.splice(0)) resolve();
  }

  async #run(key: string): Promise<void> {
    try {
      await this.#worker(key);
    } catch (error) {
      try {
        this.#onError(key, error);
      } catch {
        // A throwing error handler must not leave the key marked as running.
      }
    } finally {
      this.#running.delete(key);
      if (this.#dirty.delete(key) && !this.#stopped) this.#pending.add(key);
      this.#pump();
    }
  }
}
