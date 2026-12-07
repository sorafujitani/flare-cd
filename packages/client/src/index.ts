import type {
  ApiErrorBody,
  ApplicationInput,
  ApplicationView,
  AppEvent,
  DiffView,
  EventsView,
  HistoryEntry,
  HistoryView,
  OperationState,
  PatchSyncPolicyRequest,
  PushNotification,
  SyncRequest,
  SyncResponse,
  WhoAmI,
} from "@flare-cd/core";

/** Non-2xx response from the API; `code` is the server's `error` field (e.g. `NotFound`). */
export class FlareCdApiError extends Error {
  override readonly name = "FlareCdApiError";
  readonly status: number;
  readonly code: string;

  constructor(status: number, body: Partial<ApiErrorBody>) {
    super(body.message ?? `HTTP ${status}`);
    this.status = status;
    this.code = body.error ?? "HttpError";
  }
}

export interface ClientOptions {
  /** Server origin, e.g. `http://localhost:8080` (empty string = same origin). */
  server: string;
  token?: string;
  fetch?: typeof fetch;
}

/**
 * Accepts `""` (same origin, used by the UI) or an absolute http(s) URL. A path
 * is kept as a prefix (for servers behind a reverse proxy) without its
 * trailing slash. Credentials, queries and fragments are rejected so the token
 * is only ever sent to the configured controller.
 */
export function validateServer(server: string): string {
  if (server === "") return "";
  let url: URL;
  try {
    url = new URL(server);
  } catch {
    throw new Error(`invalid flare-cd server URL: ${server}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:")
    throw new Error(`server URL must be http(s): ${server}`);
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(`server URL must not contain credentials, query or fragment: ${server}`);
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

function errorBodyOf(value: unknown): Partial<ApiErrorBody> {
  if (typeof value !== "object" || value === null) return {};
  // SAFETY: a non-null object; both fields are type-checked below.
  const { error, message } = value as Record<string, unknown>;
  return {
    error: typeof error === "string" ? error : undefined,
    message: typeof message === "string" ? message : undefined,
  };
}

/**
 * Typed client for the flare-cd REST API (`/api/v1`). Works in browsers,
 * Node.js and Workers; every method rejects with `FlareCdApiError` on a
 * non-2xx response.
 */
export class FlareCdClient {
  readonly #server: string;
  readonly #token?: string;
  readonly #fetch: typeof fetch;

  constructor(options: ClientOptions) {
    this.#server = validateServer(options.server);
    this.#token = options.token;
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
  }

  async #request<T>(
    method: string,
    path: string,
    body?: { json?: unknown; text?: string; contentType?: string },
  ): Promise<T> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (this.#token) headers.authorization = `Bearer ${this.#token}`;
    let payload: string | undefined;
    if (body?.json !== undefined) {
      headers["content-type"] = "application/json";
      payload = JSON.stringify(body.json);
    } else if (body?.text !== undefined) {
      headers["content-type"] = body.contentType ?? "application/yaml";
      payload = body.text;
    }
    const response = await this.#fetch(`${this.#server}/api/v1${path}`, {
      method,
      headers,
      body: payload,
    });
    const text = await response.text();
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      // Proxies may answer with HTML; keep the message short.
      parsed = { message: text.slice(0, 200) };
    }
    if (!response.ok) throw new FlareCdApiError(response.status, errorBodyOf(parsed));
    // SAFETY: the server serializes the documented response type for each route.
    return parsed as T;
  }

  #app(name: string): string {
    return `/applications/${encodeURIComponent(name)}`;
  }

  whoami(): Promise<WhoAmI> {
    return this.#request("GET", "/whoami");
  }
  version(): Promise<{ version: string; kinds: string[] }> {
    return this.#request("GET", "/version");
  }
  async listApplications(): Promise<ApplicationView[]> {
    return (await this.#request<{ items: ApplicationView[] }>("GET", "/applications")).items;
  }
  getApplication(name: string): Promise<ApplicationView> {
    return this.#request("GET", this.#app(name));
  }
  /** Accepts an Application object or YAML/JSON text. */
  createApplication(
    input: ApplicationInput | string,
    options: { upsert?: boolean } = {},
  ): Promise<ApplicationView> {
    const query = options.upsert ? "?upsert=true" : "";
    return this.#request(
      "POST",
      `/applications${query}`,
      typeof input === "string" ? { text: input } : { json: input },
    );
  }
  deleteApplication(
    name: string,
    options: { cascade?: boolean } = {},
  ): Promise<{ deleted: boolean; operation?: OperationState }> {
    return this.#request("DELETE", `${this.#app(name)}${options.cascade ? "?cascade=true" : ""}`);
  }
  patchSyncPolicy(name: string, patch: PatchSyncPolicyRequest): Promise<ApplicationView> {
    return this.#request("PATCH", `${this.#app(name)}/sync-policy`, { json: patch });
  }
  refresh(name: string, options: { hard?: boolean } = {}): Promise<ApplicationView> {
    return this.#request("POST", `${this.#app(name)}/refresh${options.hard ? "?hard=true" : ""}`);
  }
  async sync(name: string, request: SyncRequest = {}): Promise<OperationState> {
    return (
      await this.#request<SyncResponse>("POST", `${this.#app(name)}/sync`, {
        json: request,
      })
    ).operation;
  }
  diff(name: string, options: { refresh?: boolean } = {}): Promise<DiffView> {
    return this.#request("GET", `${this.#app(name)}/diff${options.refresh ? "?refresh=true" : ""}`);
  }
  async history(name: string, limit = 20): Promise<HistoryEntry[]> {
    return (await this.#request<HistoryView>("GET", `${this.#app(name)}/history?limit=${limit}`))
      .entries;
  }
  async events(name: string, limit = 100): Promise<AppEvent[]> {
    return (await this.#request<EventsView>("GET", `${this.#app(name)}/events?limit=${limit}`))
      .events;
  }
  async notifyPush(push: PushNotification): Promise<string[]> {
    return (
      await this.#request<{ applications: string[] }>("POST", "/webhooks/git", { json: push })
    ).applications;
  }
}
