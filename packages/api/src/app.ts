import {
  ApplicationExistsError,
  ApplicationNotFoundError,
  CascadeDeleteError,
  type ApplicationController,
} from "@flare-cd/controller";
import {
  InvalidApplicationError,
  errorMessage,
  isPlainObject,
  silentLogger,
  type ApiErrorBody,
  type EventsView,
  type HistoryView,
  type Logger,
  type PatchSyncPolicyRequest,
  type ResourceRef,
  type Role,
  type SyncOptions,
  type SyncResponse,
  type WhoAmI,
} from "@flare-cd/core";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { parse as parseYaml } from "yaml";
import { authenticate, hasRole, verifyGitHubSignature, type AuthConfig } from "./auth.ts";

export interface ApiOptions {
  controller: ApplicationController;
  auth: AuthConfig;
  /** Shared secret for GitHub push webhooks; the webhook is disabled when unset. */
  githubWebhookSecret?: string;
  /** Reported by `GET /api/v1/version`. */
  version?: string;
  /** Receives unexpected (500) errors; defaults to a silent logger. */
  logger?: Logger;
  /** Maximum accepted request body in bytes (default 1 MiB). */
  maxBodyBytes?: number;
}

type Env = { Variables: { user: WhoAmI } };

class HttpError extends Error {
  readonly status: 400 | 401 | 403 | 404 | 409 | 413;
  constructor(status: HttpError["status"], message: string) {
    super(message);
    this.status = status;
  }
}

const defaultMaxBodyBytes = 1024 * 1024;

function errorBody(error: string, message: string): ApiErrorBody {
  return { error, message };
}

function requireRole(role: Role): MiddlewareHandler<Env> {
  return async (c, next) => {
    if (!hasRole(c.get("user"), role)) throw new HttpError(403, `role ${role} required`);
    await next();
  };
}

async function readText(c: Context, maxBytes: number): Promise<string> {
  // Reject early when the client announces an oversized body, then enforce the
  // limit on the actual bytes because the header is optional and untrusted.
  const declared = Number(c.req.header("content-length") ?? 0);
  if (declared > maxBytes) throw new HttpError(413, "request body too large");
  const bytes = await c.req.arrayBuffer();
  if (bytes.byteLength > maxBytes) throw new HttpError(413, "request body too large");
  return new TextDecoder().decode(bytes);
}

/** Parses a JSON or YAML request body; an empty body is `{}`. */
async function readBody(c: Context, maxBytes: number): Promise<unknown> {
  const text = await readText(c, maxBytes);
  if (!text.trim()) return {};
  try {
    const type = c.req.header("content-type") ?? "";
    // YAML is a superset of JSON, so YAML parsing accepts both.
    return type.includes("json") ? (JSON.parse(text) as unknown) : (parseYaml(text) as unknown);
  } catch (error) {
    throw new HttpError(400, `invalid request body: ${errorMessage(error)}`);
  }
}

async function readObject(c: Context, maxBytes: number): Promise<Record<string, unknown>> {
  const body = await readBody(c, maxBytes);
  if (!isPlainObject(body)) throw new HttpError(400, "request body must be an object");
  return body;
}

function optionalBoolean(body: Record<string, unknown>, key: string): boolean | undefined {
  const value = body[key];
  if (value === undefined || typeof value === "boolean") return value;
  throw new HttpError(400, `${key} must be a boolean`);
}

function optionalString(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  if (value === undefined || typeof value === "string") return value;
  throw new HttpError(400, `${key} must be a string`);
}

function parseRefs(value: unknown): ResourceRef[] | undefined {
  if (value === undefined) return undefined;
  const invalid = () => new HttpError(400, "resources must be an array of {kind, name}");
  if (!Array.isArray(value)) throw invalid();
  return value.map((item: unknown) => {
    if (!isPlainObject(item) || typeof item.kind !== "string" || typeof item.name !== "string")
      throw invalid();
    return { kind: item.kind, name: item.name };
  });
}

/** Validates `POST /applications/:name/sync`. */
export function parseSyncRequest(body: Record<string, unknown>): SyncOptions {
  return {
    prune: optionalBoolean(body, "prune") ?? false,
    dryRun: optionalBoolean(body, "dryRun") ?? false,
    revision: optionalString(body, "revision") || undefined,
    resources: parseRefs(body.resources),
  };
}

/** Validates `PATCH /applications/:name/sync-policy`. */
export function parsePatchSyncPolicy(body: Record<string, unknown>): PatchSyncPolicyRequest {
  const patch: PatchSyncPolicyRequest = {};
  if (body.automated === null) patch.automated = null;
  else if (body.automated !== undefined) {
    if (!isPlainObject(body.automated))
      throw new HttpError(400, "automated must be an object or null");
    patch.automated = {
      prune: optionalBoolean(body.automated, "prune"),
      selfHeal: optionalBoolean(body.automated, "selfHeal"),
      allowEmpty: optionalBoolean(body.automated, "allowEmpty"),
    };
  }
  if (body.syncOptions !== undefined) {
    const options = body.syncOptions;
    if (!Array.isArray(options) || !options.every((o): o is string => typeof o === "string"))
      throw new HttpError(400, "syncOptions must be an array of strings");
    patch.syncOptions = options;
  }
  return patch;
}

function limitParam(value: string | undefined, fallback: number): number {
  const n = Number(value ?? fallback);
  return Number.isInteger(n) && n > 0 ? Math.min(n, 500) : fallback;
}

/**
 * Builds the HTTP API. Routes under `/api/v1` require a bearer token (or the
 * configured anonymous role); `/healthz`, `/metrics` and the HMAC-signed
 * GitHub webhook are public. Mount the returned app at the server root.
 */
export function createApi(options: ApiOptions): Hono<Env> {
  const { controller } = options;
  const logger = options.logger ?? silentLogger;
  const maxBody = options.maxBodyBytes ?? defaultMaxBodyBytes;
  const app = new Hono<Env>();

  app.onError((error, c) => {
    if (error instanceof HttpError)
      return c.json(errorBody("RequestError", error.message), error.status);
    if (error instanceof ApplicationNotFoundError)
      return c.json(errorBody("NotFound", error.message), 404);
    if (error instanceof ApplicationExistsError)
      return c.json(errorBody("AlreadyExists", error.message), 409);
    if (error instanceof InvalidApplicationError)
      return c.json(errorBody("InvalidApplication", error.message), 400);
    if (error instanceof CascadeDeleteError)
      return c.json(errorBody("CascadeDeleteFailed", error.message), 409);
    logger.error("unhandled API error", {
      method: c.req.method,
      path: c.req.path,
      error: errorMessage(error),
    });
    return c.json(errorBody("InternalError", errorMessage(error)), 500);
  });

  app.get("/healthz", (c) => c.text("ok"));
  app.get("/metrics", (c) =>
    c.text(controller.renderMetrics(), 200, { "content-type": "text/plain; version=0.0.4" }),
  );

  // GitHub webhook authenticates with its HMAC signature instead of a bearer token.
  app.post("/api/v1/webhooks/github", async (c) => {
    if (!options.githubWebhookSecret) throw new HttpError(404, "GitHub webhook is not configured");
    const body = await readText(c, maxBody);
    if (
      !(await verifyGitHubSignature(
        options.githubWebhookSecret,
        body,
        c.req.header("x-hub-signature-256"),
      ))
    ) {
      throw new HttpError(401, "invalid webhook signature");
    }
    const event = c.req.header("x-github-event");
    if (event === "ping") return c.json({ ok: true });
    if (event !== "push") return c.json({ ignored: event ?? "unknown" });
    let payload: unknown;
    try {
      payload = JSON.parse(body);
    } catch {
      throw new HttpError(400, "invalid JSON payload");
    }
    if (!isPlainObject(payload)) throw new HttpError(400, "invalid JSON payload");
    const repository = isPlainObject(payload.repository) ? payload.repository : {};
    const repoURL = [repository.clone_url, repository.html_url].find(
      (u): u is string => typeof u === "string",
    );
    if (!repoURL) throw new HttpError(400, "payload has no repository URL");
    const applications = await controller.notifyPush({
      repoURL,
      ref: typeof payload.ref === "string" ? payload.ref : undefined,
      revision: typeof payload.after === "string" ? payload.after : undefined,
    });
    return c.json({ applications });
  });

  const api = new Hono<Env>();
  api.use(async (c, next) => {
    const user = await authenticate(options.auth, c.req.header("authorization"));
    if (!user) throw new HttpError(401, "missing or invalid bearer token");
    c.set("user", user);
    await next();
  });

  api.get("/version", (c) =>
    c.json({ version: options.version ?? "dev", kinds: controller.registry.kinds() }),
  );
  api.get("/whoami", (c) => c.json(c.get("user")));

  api.get("/applications", async (c) => c.json({ items: await controller.listApplications() }));
  api.post("/applications", requireRole("admin"), async (c) => {
    const view = await controller.createApplication(await readBody(c, maxBody), {
      upsert: c.req.query("upsert") === "true",
    });
    return c.json(view, 201);
  });
  api.get("/applications/:name", async (c) =>
    c.json(await controller.getApplication(c.req.param("name"))),
  );
  api.delete("/applications/:name", requireRole("admin"), async (c) => {
    const operation = await controller.deleteApplication(c.req.param("name"), {
      cascade: c.req.query("cascade") === "true",
      initiator: { username: c.get("user").name },
    });
    return c.json({ deleted: true, operation });
  });
  api.patch("/applications/:name/sync-policy", requireRole("admin"), async (c) => {
    const patch = parsePatchSyncPolicy(await readObject(c, maxBody));
    return c.json(
      await controller.patchSyncPolicy(c.req.param("name"), patch, {
        username: c.get("user").name,
      }),
    );
  });
  api.post("/applications/:name/refresh", requireRole("operator"), async (c) => {
    return c.json(
      await controller.refresh(c.req.param("name"), {
        hard: c.req.query("hard") === "true",
        trigger: "manual",
      }),
    );
  });
  api.post("/applications/:name/sync", requireRole("operator"), async (c) => {
    const request = parseSyncRequest(await readObject(c, maxBody));
    const operation = await controller.sync(c.req.param("name"), request, {
      username: c.get("user").name,
    });
    return c.json({ operation } satisfies SyncResponse);
  });
  api.get("/applications/:name/diff", async (c) =>
    c.json(
      await controller.diff(c.req.param("name"), {
        // Readonly users get the stored comparison; a live refresh calls Cloudflare.
        refresh: c.req.query("refresh") === "true" && hasRole(c.get("user"), "operator"),
      }),
    ),
  );
  api.get("/applications/:name/history", async (c) => {
    const name = c.req.param("name");
    await controller.getApplication(name);
    return c.json({
      app: name,
      entries: await controller.history(name, limitParam(c.req.query("limit"), 20)),
    } satisfies HistoryView);
  });
  api.get("/applications/:name/events", async (c) => {
    const name = c.req.param("name");
    await controller.getApplication(name);
    return c.json({
      app: name,
      events: await controller.events(name, limitParam(c.req.query("limit"), 100)),
    } satisfies EventsView);
  });

  // Generic push notification for non-GitHub hosts / CI pipelines.
  api.post("/webhooks/git", requireRole("operator"), async (c) => {
    const body = await readObject(c, maxBody);
    const repoURL = optionalString(body, "repoURL");
    if (!repoURL) throw new HttpError(400, "repoURL is required");
    const applications = await controller.notifyPush({
      repoURL,
      ref: optionalString(body, "ref"),
      revision: optionalString(body, "revision"),
    });
    return c.json({ applications });
  });

  app.route("/api/v1", api);
  return app;
}
