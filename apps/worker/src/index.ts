import { createApi, parseTokenList } from "@flare-cd/api";
import { ApplicationController, envCredentials, envSecrets } from "@flare-cd/controller";
import { createLogger, parseDuration, type LogLevel } from "@flare-cd/core";
import { GitHubSourceProvider, SourceController } from "@flare-cd/source";
import { SqlStore, durableObjectSqlDriver } from "@flare-cd/store";
// `cloudflare:workers` is provided by the Workers runtime, not an npm package.
import { DurableObject } from "cloudflare:workers";

export interface Env {
  CONTROL_PLANE: DurableObjectNamespace<ControlPlane>;
  ASSETS: Fetcher;
  CLOUDFLARE_API_TOKEN?: string;
  GITHUB_TOKEN?: string;
  FLARECD_TOKENS?: string;
  FLARECD_GITHUB_WEBHOOK_SECRET?: string;
  FLARECD_RECONCILE_INTERVAL?: string;
  FLARECD_ARTIFACT_HOSTS?: string;
  FLARECD_LOG_LEVEL?: string;
  [key: string]: unknown;
}

/** String-valued vars and secrets only (bindings are objects). */
function stringEnv(env: Env): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  );
}

const TICK_MS = 15_000;

const logLevels = new Set<string>(["debug", "info", "warn", "error"] satisfies LogLevel[]);
const isLogLevel = (value: string | undefined): value is LogLevel =>
  value !== undefined && logLevels.has(value);

/**
 * Single Durable Object hosting the control plane: SQLite-backed state,
 * the reconciliation loop (driven by alarms) and the REST API.
 */
export class ControlPlane extends DurableObject<Env> {
  readonly #controller: ApplicationController;
  readonly #api: ReturnType<typeof createApi>;
  readonly #ready: Promise<void>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const vars = stringEnv(env);
    const logger = createLogger({
      level: isLogLevel(vars.FLARECD_LOG_LEVEL) ? vars.FLARECD_LOG_LEVEL : "info",
      fields: { component: "flare-cd" },
    });
    const store = new SqlStore(durableObjectSqlDriver(ctx.storage.sql));
    this.#controller = new ApplicationController({
      store,
      sources: new SourceController({
        providers: [new GitHubSourceProvider({ token: vars.GITHUB_TOKEN })],
      }),
      credentials: envCredentials(vars),
      secrets: envSecrets(vars),
      cloudflare: {
        artifactHosts: (vars.FLARECD_ARTIFACT_HOSTS ?? "")
          .split(",")
          .map((h) => h.trim())
          .filter(Boolean),
      },
      logger,
      reconcileIntervalMs: parseDuration(vars.FLARECD_RECONCILE_INTERVAL ?? "3m"),
      tickIntervalMs: TICK_MS,
    });
    this.#api = createApi({
      controller: this.#controller,
      auth: { tokens: parseTokenList(vars.FLARECD_TOKENS) },
      githubWebhookSecret: vars.FLARECD_GITHUB_WEBHOOK_SECRET,
      logger,
    });
    this.#ready = ctx.blockConcurrencyWhile(async () => {
      await store.migrate();
      if ((await ctx.storage.getAlarm()) === null) await ctx.storage.setAlarm(Date.now() + 1_000);
    });
  }

  override async fetch(request: Request): Promise<Response> {
    await this.#ready;
    const response = await this.#api.fetch(request);
    // Reconciliations queued by the request (create, webhook, ...) finish in the background.
    this.ctx.waitUntil(this.#controller.idle());
    return response;
  }

  /** Called by the cron trigger to make sure the alarm loop is armed. */
  async ensureScheduled(): Promise<void> {
    await this.#ready;
    if ((await this.ctx.storage.getAlarm()) === null)
      await this.ctx.storage.setAlarm(Date.now() + 1_000);
  }

  override async alarm(): Promise<void> {
    await this.#ready;
    try {
      await this.#controller.reconcileDue({ wait: true });
    } finally {
      await this.ctx.storage.setAlarm(Date.now() + TICK_MS);
    }
  }
}

function controlPlane(env: Env): DurableObjectStub<ControlPlane> {
  return env.CONTROL_PLANE.get(env.CONTROL_PLANE.idFromName("default"));
}

export default {
  async fetch(request, env): Promise<Response> {
    let pathname: string;
    try {
      ({ pathname } = new URL(request.url));
    } catch {
      return new Response("bad request", { status: 400 });
    }
    if (pathname.startsWith("/api/") || pathname === "/healthz" || pathname === "/metrics") {
      return controlPlane(env).fetch(request);
    }
    return env.ASSETS.fetch(request);
  },
  async scheduled(_controller, env): Promise<void> {
    await controlPlane(env).ensureScheduled();
  },
} satisfies ExportedHandler<Env>;
