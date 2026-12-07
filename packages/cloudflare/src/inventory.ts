interface Entry {
  expiresAt: number;
  value: Promise<unknown>;
}

/**
 * Cache of live Cloudflare state shared across reconciliation loops. Listing
 * endpoints are cached per scope (e.g. all DNS records of a zone) so a refresh
 * of N resources costs one API call per scope instead of N. Writes invalidate
 * the affected scope; hard refreshes clear everything.
 */
export class Inventory {
  readonly #ttlMs: number;
  readonly #now: () => number;
  readonly #entries = new Map<string, Entry>();
  #hits = 0;
  #misses = 0;

  constructor(options: { ttlMs?: number; now?: () => number } = {}) {
    this.#ttlMs = options.ttlMs ?? 60_000;
    this.#now = options.now ?? (() => Date.now());
  }

  async get<T>(key: string, loader: () => Promise<T>): Promise<T> {
    const now = this.#now();
    const entry = this.#entries.get(key);
    if (entry && entry.expiresAt > now) {
      this.#hits++;
      // SAFETY: each key is always populated by the same loader, so the cached
      // promise has the type the caller's loader returns.
      return entry.value as Promise<T>;
    }
    this.#misses++;
    const value = loader();
    this.#entries.set(key, { expiresAt: now + this.#ttlMs, value });
    try {
      return await value;
    } catch (error) {
      if (this.#entries.get(key)?.value === value) this.#entries.delete(key);
      throw error;
    }
  }

  /** Drops entries whose key starts with `prefix` (or all entries). */
  invalidate(prefix?: string): void {
    if (prefix === undefined) {
      this.#entries.clear();
      return;
    }
    for (const key of this.#entries.keys()) if (key.startsWith(prefix)) this.#entries.delete(key);
  }

  stats(): { entries: number; hits: number; misses: number } {
    return { entries: this.#entries.size, hits: this.#hits, misses: this.#misses };
  }
}
