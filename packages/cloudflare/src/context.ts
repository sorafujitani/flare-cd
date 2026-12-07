import { silentLogger, type Logger } from "@flare-cd/core";
import type { CloudflareClient } from "./client.ts";
import { Inventory } from "./inventory.ts";

export interface Zone {
  id: string;
  name: string;
  status: string;
  paused?: boolean;
  account?: { id: string; name?: string };
}

/** Read access to the Git snapshot the manifests were rendered from. */
export interface SourceReader {
  readFile(path: string): Promise<Uint8Array>;
  /** Repository-relative paths of all files below `dir` (recursive). */
  listFiles(dir: string): Promise<string[]>;
}

export interface SecretRef {
  env?: string;
  secret?: string;
}

export interface SecretResolver {
  resolve(ref: SecretRef): Promise<string | undefined>;
}

export class ZoneDirectory {
  readonly #client: CloudflareClient;
  readonly #accountId: string;
  readonly #inventory: Inventory;

  constructor(client: CloudflareClient, accountId: string, inventory: Inventory) {
    this.#client = client;
    this.#accountId = accountId;
    this.#inventory = inventory;
  }

  list(): Promise<Zone[]> {
    return this.#inventory.get(`zones:${this.#accountId}`, () =>
      this.#client.list<Zone>("/zones", { query: { "account.id": this.#accountId }, perPage: 50 }),
    );
  }

  async byName(name: string): Promise<Zone> {
    const wanted = name.toLowerCase().replace(/\.$/, "");
    const zone = (await this.list()).find((z) => z.name.toLowerCase() === wanted);
    if (!zone) throw new Error(`zone ${name} not found in account ${this.#accountId}`);
    return zone;
  }

  async byId(id: string): Promise<Zone | undefined> {
    return (await this.list()).find((z) => z.id === id);
  }

  /** Zone with the longest name that is a suffix of `hostname`. */
  async forHostname(hostname: string): Promise<Zone | undefined> {
    const host = hostname
      .toLowerCase()
      .replace(/^\*\.?/, "")
      .replace(/\.$/, "");
    let best: Zone | undefined;
    for (const zone of await this.list()) {
      const name = zone.name.toLowerCase();
      if ((host === name || host.endsWith(`.${name}`)) && (!best || name.length > best.name.length))
        best = zone;
    }
    return best;
  }
}

/** Everything a resource handler needs to talk to one Cloudflare account. */
export interface CloudflareContext {
  accountId: string;
  client: CloudflareClient;
  inventory: Inventory;
  zones: ZoneDirectory;
  secrets: SecretResolver;
  source?: SourceReader;
  /** Used to download Worker artifacts referenced by URL. */
  fetch: typeof fetch;
  logger: Logger;
}

export interface CloudflareContextOptions {
  accountId: string;
  client: CloudflareClient;
  inventory?: Inventory;
  secrets?: SecretResolver;
  source?: SourceReader;
  /** Overrides artifact downloads entirely (tests). */
  fetch?: typeof fetch;
  /**
   * Hostnames Worker artifacts may be downloaded from (exact match or
   * `*.example.com`). Artifact downloads are disabled when empty.
   */
  artifactHosts?: readonly string[];
  logger?: Logger;
}

export const noSecrets: SecretResolver = { resolve: () => Promise.resolve(undefined) };

export function createCloudflareContext(options: CloudflareContextOptions): CloudflareContext {
  const inventory = options.inventory ?? new Inventory();
  return {
    accountId: options.accountId,
    client: options.client,
    inventory,
    zones: new ZoneDirectory(options.client, options.accountId, inventory),
    secrets: options.secrets ?? noSecrets,
    source: options.source,
    fetch: options.fetch ?? createArtifactFetch(options.artifactHosts ?? []),
    logger: options.logger ?? silentLogger,
  };
}

const privateHost =
  /^(localhost|.*\.localhost|.*\.internal|.*\.local|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.\d+\.\d+|0\.0\.0\.0|\[.*\])$/i;

/**
 * Validates a Worker artifact URL declared in Git: HTTPS only and no loopback,
 * link-local, private-range or IPv6-literal hosts, so manifests cannot make the
 * controller probe its own network.
 */
export function validateArtifactUrl(value: string, allowedHosts: readonly string[]): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`invalid artifact URL: ${value}`);
  }
  if (url.protocol !== "https:") throw new Error(`artifact URL must use https: ${value}`);
  const host = url.hostname.toLowerCase();
  if (privateHost.test(host)) throw new Error(`artifact URL host is not allowed: ${host}`);
  const allowed = allowedHosts.some((pattern) => {
    const p = pattern.toLowerCase();
    return p.startsWith("*.") ? host.endsWith(p.slice(1)) : host === p;
  });
  if (!allowed) {
    throw new Error(
      allowedHosts.length === 0
        ? "artifact downloads are disabled; configure the artifact host allowlist (FLARECD_ARTIFACT_HOSTS)"
        : `artifact host ${host} is not in the allowlist (${allowedHosts.join(", ")})`,
    );
  }
  return url;
}

function createArtifactFetch(allowedHosts: readonly string[]): typeof fetch {
  return (input, init) => {
    let url: URL;
    try {
      url = validateArtifactUrl(input instanceof Request ? input.url : String(input), allowedHosts);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
    // Redirects are refused so an allowlisted host cannot bounce the request elsewhere.
    return fetch(url.href, { ...init, redirect: "error" });
  };
}

export class ImmutableFieldError extends Error {
  override readonly name = "ImmutableFieldError";
  constructor(kind: string, fields: string[]) {
    super(
      `${kind}: field(s) ${fields.join(", ")} cannot be changed in place; delete and recreate the resource (rename metadata.name to force replacement)`,
    );
  }
}
