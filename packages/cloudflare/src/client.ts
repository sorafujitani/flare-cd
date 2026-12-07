import { silentLogger, sleep, type Logger } from "@flare-cd/core";
import { defaultRateLimiter, type RateLimiter } from "./rate-limit.ts";

export const CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";

export interface CloudflareMessage {
  code: number;
  message: string;
}

interface Envelope<T> {
  success: boolean;
  errors?: CloudflareMessage[];
  messages?: CloudflareMessage[];
  result: T;
  result_info?: {
    page?: number;
    per_page?: number;
    total_pages?: number;
    count?: number;
    total_count?: number;
    /** Next-page token of cursor-paginated endpoints (R2 buckets, DNS records). */
    cursor?: string;
    /** Next-page token of the Rulesets API. */
    cursors?: { after?: string };
  };
}

export class CloudflareApiError extends Error {
  override readonly name = "CloudflareApiError";
  readonly status: number;
  readonly errors: CloudflareMessage[];
  readonly method: string;
  readonly path: string;

  constructor(init: { status: number; errors: CloudflareMessage[]; method: string; path: string }) {
    const detail =
      init.errors.map((e) => `${e.code}: ${e.message}`).join("; ") || `HTTP ${init.status}`;
    super(`${init.method} ${init.path} failed (${init.status}): ${detail}`);
    this.status = init.status;
    this.errors = init.errors;
    this.method = init.method;
    this.path = init.path;
  }
}

/**
 * Error codes Cloudflare uses for "object does not exist", in case they come
 * with a non-404 status: 7003 (no route for the object id), 7404 (D1
 * database), 10006 (R2 bucket), 10007 (Workers script), 10013 (KV namespace),
 * 81044 (DNS record), 8000007 (Pages project).
 */
const notFoundCodes = new Set([7003, 7404, 10006, 10007, 10013, 12000, 81044, 8000007]);

export function isNotFound(error: unknown): boolean {
  if (!(error instanceof CloudflareApiError)) return false;
  return error.status === 404 || error.errors.some((e) => notFoundCodes.has(e.code));
}

export type QueryValue = string | number | boolean | undefined;

export interface RequestOptions {
  query?: Record<string, QueryValue>;
  /** JSON body. */
  body?: unknown;
  /** Multipart body (Workers script uploads). */
  form?: FormData;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

export interface ListOptions<T> {
  query?: Record<string, QueryValue>;
  /** Must not exceed the endpoint's documented `per_page` maximum. */
  perPage?: number;
  /**
   * `page` (default) for page/per_page pagination, `cursor` for endpoints that
   * return `result_info.cursor` or `result_info.cursors.after`, `none` for
   * endpoints that return everything at once.
   */
  pagination?: "page" | "cursor" | "none";
  /** Extracts the item array when `result` is not the array itself. */
  select?: (result: unknown) => T[];
  headers?: Record<string, string>;
}

export interface CloudflareClientOptions {
  apiToken: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  rateLimiter?: RateLimiter;
  /** Retries for 429, 5xx and network errors (idempotent requests only for 5xx/network). */
  maxRetries?: number;
  retryBaseDelayMs?: number;
  maxRetryDelayMs?: number;
  userAgent?: string;
  logger?: Logger;
  sleep?: (ms: number) => Promise<void>;
}

function validateBaseUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`invalid Cloudflare API base URL: ${value}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Cloudflare API base URL must be http(s): ${value}`);
  }
  return value.replace(/\/+$/, "");
}

const idempotent = new Set(["GET", "HEAD", "PUT", "DELETE", "OPTIONS"]);

/** Thin fetch-based Cloudflare v4 API client with rate limiting, retries and pagination. */
export class CloudflareClient {
  readonly #token: string;
  readonly #baseUrl: string;
  readonly #fetch: typeof fetch;
  readonly #limiter: RateLimiter;
  readonly #maxRetries: number;
  readonly #baseDelay: number;
  readonly #maxDelay: number;
  readonly #userAgent: string;
  readonly #logger: Logger;
  readonly #sleep: (ms: number) => Promise<void>;
  #requestCount = 0;

  constructor(options: CloudflareClientOptions) {
    this.#token = options.apiToken;
    this.#baseUrl = validateBaseUrl(options.baseUrl ?? CLOUDFLARE_API_BASE);
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#limiter = options.rateLimiter ?? defaultRateLimiter();
    this.#maxRetries = options.maxRetries ?? 5;
    this.#baseDelay = options.retryBaseDelayMs ?? 500;
    this.#maxDelay = options.maxRetryDelayMs ?? 30_000;
    this.#userAgent = options.userAgent ?? "flare-cd";
    this.#logger = options.logger ?? silentLogger;
    this.#sleep = options.sleep ?? ((ms) => sleep(ms));
  }

  /** Number of HTTP requests sent (including retries); useful for metrics. */
  get requestCount(): number {
    return this.#requestCount;
  }

  #url(path: string, query?: Record<string, QueryValue>): string {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined) params.set(key, String(value));
    }
    const search = params.size > 0 ? `?${params.toString()}` : "";
    return `${this.#baseUrl}${path.startsWith("/") ? path : `/${path}`}${search}`;
  }

  #backoff(attempt: number): number {
    const exp = Math.min(this.#maxDelay, this.#baseDelay * 2 ** attempt);
    return Math.round(exp / 2 + Math.random() * (exp / 2));
  }

  /** Sends a request and returns the raw Response after retries (no envelope parsing). */
  async raw(method: string, path: string, options: RequestOptions = {}): Promise<Response> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.#token}`,
      "user-agent": this.#userAgent,
      ...options.headers,
    };
    let body: string | FormData | undefined;
    if (options.form) body = options.form;
    else if (options.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(options.body);
    }
    const url = this.#url(path, options.query);
    for (let attempt = 0; ; attempt++) {
      await this.#limiter.acquire(options.signal);
      this.#requestCount++;
      let response: Response;
      try {
        response = await this.#fetch(url, { method, headers, body, signal: options.signal });
      } catch (error) {
        if (options.signal?.aborted || !idempotent.has(method) || attempt >= this.#maxRetries)
          throw error;
        const delay = this.#backoff(attempt);
        this.#logger.warn("cloudflare request failed, retrying", {
          method,
          path,
          attempt,
          delay,
          error,
        });
        await this.#sleep(delay);
        continue;
      }
      const retryable =
        response.status === 429 || (response.status >= 500 && idempotent.has(method));
      if (!retryable || attempt >= this.#maxRetries) return response;
      const retryAfter = Number(response.headers.get("retry-after"));
      const delay =
        Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : this.#backoff(attempt);
      if (response.status === 429) this.#limiter.pause(delay);
      this.#logger.warn("cloudflare request throttled or failed, retrying", {
        method,
        path,
        status: response.status,
        attempt,
        delay,
      });
      await response.body?.cancel();
      await this.#sleep(delay);
    }
  }

  async #envelope<T>(method: string, path: string, options: RequestOptions): Promise<Envelope<T>> {
    const response = await this.raw(method, path, options);
    const text = await response.text();
    let parsed: Envelope<T> | undefined;
    try {
      parsed = text ? (JSON.parse(text) as Envelope<T>) : undefined;
    } catch {
      parsed = undefined;
    }
    if (!response.ok || (parsed && parsed.success === false)) {
      throw new CloudflareApiError({
        status: response.status,
        errors: parsed?.errors ?? [
          { code: response.status, message: text.slice(0, 300) || response.statusText },
        ],
        method,
        path,
      });
    }
    return parsed ?? ({ success: true, result: null } as Envelope<T>);
  }

  async request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    return (await this.#envelope<T>(method, path, options)).result;
  }

  /** Like `request`, but resolves to null when the object does not exist. */
  async requestOrNull<T>(
    method: string,
    path: string,
    options: RequestOptions = {},
  ): Promise<T | null> {
    try {
      return await this.request<T>(method, path, options);
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  get<T>(path: string, query?: Record<string, QueryValue>): Promise<T> {
    return this.request<T>("GET", path, { query });
  }

  /** Fetches every page of a list endpoint. */
  async list<T>(path: string, options: ListOptions<T> = {}): Promise<T[]> {
    const mode = options.pagination ?? "page";
    const perPage = options.perPage ?? 100;
    const select =
      options.select ?? ((result: unknown) => (Array.isArray(result) ? (result as T[]) : []));
    const items: T[] = [];
    let page = 1;
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    for (let guard = 0; guard < 10_000; guard++) {
      const query: Record<string, QueryValue> = { ...options.query };
      if (mode === "page") Object.assign(query, { page, per_page: perPage });
      if (mode === "cursor") Object.assign(query, { per_page: perPage, cursor });
      const envelope = await this.#envelope<unknown>("GET", path, {
        query,
        headers: options.headers,
      });
      const batch = select(envelope.result);
      items.push(...batch);
      const info = envelope.result_info;
      if (mode === "none") break;
      if (mode === "cursor") {
        cursor = info?.cursor || info?.cursors?.after || undefined;
        if (!cursor || batch.length === 0 || seenCursors.has(cursor)) break;
        seenCursors.add(cursor);
        continue;
      }
      if (batch.length === 0) break;
      // Not every endpoint reports total_pages (KV and D1 only report total_count).
      const totalPages = info?.total_pages;
      const totalCount = info?.total_count;
      if (totalPages !== undefined) {
        if (page >= totalPages) break;
      } else if (totalCount !== undefined) {
        if (items.length >= totalCount) break;
      } else if (batch.length < perPage) break;
      page++;
    }
    return items;
  }
}
