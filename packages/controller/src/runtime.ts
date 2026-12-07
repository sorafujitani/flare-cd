import {
  CloudflareClient,
  Inventory,
  TokenBucket,
  createCloudflareContext,
  type CloudflareContext,
  type SecretRef,
  type SecretResolver,
  type SourceReader,
} from "@flare-cd/cloudflare";
import type { Application, Logger } from "@flare-cd/core";

/** Supplies API tokens; the controller never stores them. */
export interface CredentialsProvider {
  cloudflareToken(app: Application): Promise<string | undefined>;
}

/**
 * Resolves tokens from an environment-like map:
 * 1. `destination.credentialsRef` names the variable explicitly,
 * 2. `CLOUDFLARE_API_TOKEN_<ACCOUNT_ID>` scopes a token to one account,
 * 3. `CLOUDFLARE_API_TOKEN` is the fallback.
 */
export function envCredentials(env: Record<string, string | undefined>): CredentialsProvider {
  return {
    cloudflareToken: (app) => {
      const { credentialsRef, accountId } = app.spec.destination;
      if (credentialsRef) return Promise.resolve(env[credentialsRef]);
      return Promise.resolve(
        env[`CLOUDFLARE_API_TOKEN_${accountId.toUpperCase()}`] ?? env.CLOUDFLARE_API_TOKEN,
      );
    },
  };
}

/**
 * Resolves Worker secret bindings: `{ env: NAME }` reads `NAME`, `{ secret: key }`
 * reads `FLARECD_SECRET_<KEY>` (upper-cased, non-alphanumerics → `_`).
 */
export function envSecrets(env: Record<string, string | undefined>): SecretResolver {
  return {
    resolve: (ref: SecretRef) => {
      if (ref.env) return Promise.resolve(env[ref.env]);
      if (ref.secret)
        return Promise.resolve(
          env[`FLARECD_SECRET_${ref.secret.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`],
        );
      return Promise.resolve(undefined);
    },
  };
}

export interface CloudflareRuntimeOptions {
  credentials: CredentialsProvider;
  secrets: SecretResolver;
  baseUrl?: string;
  /** Overrides `fetch` for API calls (tests / demo mode). */
  fetch?: typeof fetch;
  /** Overrides artifact downloads (tests / demo mode). */
  artifactFetch?: typeof fetch;
  artifactHosts?: string[];
  inventoryTtlMs?: number;
  logger: Logger;
}

interface Account {
  client: CloudflareClient;
  inventory: Inventory;
}

/**
 * Holds one API client + inventory per (token, account). Clients that share a
 * token share a rate limiter, because Cloudflare limits per user/token.
 */
export class CloudflareRuntime {
  readonly #options: CloudflareRuntimeOptions;
  readonly #accounts = new Map<string, Account>();
  readonly #limiters = new Map<string, TokenBucket>();

  constructor(options: CloudflareRuntimeOptions) {
    this.#options = options;
  }

  async context(
    app: Application,
    source?: SourceReader,
    options: { hard?: boolean } = {},
  ): Promise<CloudflareContext> {
    const token = await this.#options.credentials.cloudflareToken(app);
    if (!token) {
      throw new Error(
        `no Cloudflare API token for account ${app.spec.destination.accountId} (set destination.credentialsRef, CLOUDFLARE_API_TOKEN_<ACCOUNT_ID> or CLOUDFLARE_API_TOKEN)`,
      );
    }
    const accountId = app.spec.destination.accountId;
    const tokenKey = await this.#fingerprint(token);
    const key = `${tokenKey}:${accountId}`;
    let account = this.#accounts.get(key);
    if (!account) {
      let limiter = this.#limiters.get(tokenKey);
      if (!limiter) {
        limiter = new TokenBucket({ capacity: 100, refillPerSecond: 3.5 });
        this.#limiters.set(tokenKey, limiter);
      }
      account = {
        client: new CloudflareClient({
          apiToken: token,
          baseUrl: this.#options.baseUrl,
          fetch: this.#options.fetch,
          rateLimiter: limiter,
          logger: this.#options.logger,
        }),
        inventory: new Inventory({ ttlMs: this.#options.inventoryTtlMs }),
      };
      this.#accounts.set(key, account);
    }
    if (options.hard) account.inventory.invalidate();
    return createCloudflareContext({
      accountId,
      client: account.client,
      inventory: account.inventory,
      secrets: this.#options.secrets,
      source,
      fetch: this.#options.artifactFetch,
      artifactHosts: this.#options.artifactHosts,
      logger: this.#options.logger.child({ app: app.metadata.name }),
    });
  }

  /** Total API requests sent by all clients (for metrics). */
  requestCount(): number {
    let total = 0;
    for (const account of this.#accounts.values()) total += account.client.requestCount;
    return total;
  }

  async #fingerprint(token: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
    return [...new Uint8Array(digest)]
      .slice(0, 8)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
}
