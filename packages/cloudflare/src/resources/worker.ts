import {
  sha256Hex,
  sortBy,
  stableStringify,
  toJson,
  type Json,
  type JsonObject,
  type LiveObject,
} from "@flare-cd/core";
import * as z from "zod";
import type { CloudflareContext, SecretRef } from "../context.ts";
import {
  changedFields,
  defineCloudflareHandler,
  deleteIgnoringNotFound,
  type CfInput,
} from "./common.ts";
import { r2BucketName } from "./storage.ts";

// ---------------------------------------------------------------- spec

const SecretRefSchema = z
  .object({ env: z.string().optional(), secret: z.string().optional() })
  .refine((ref) => ref.env !== undefined || ref.secret !== undefined, "env or secret is required");

const BindingSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("kv_namespace"),
      name: z.string(),
      namespaceId: z.string().optional(),
      namespaceRef: z.string().optional(),
    })
    .refine(
      (b) => (b.namespaceId === undefined) !== (b.namespaceRef === undefined),
      "set exactly one of namespaceId or namespaceRef",
    ),
  z
    .object({
      type: z.literal("r2_bucket"),
      name: z.string(),
      bucketName: z.string().optional(),
      bucketRef: z.string().optional(),
      jurisdiction: z.string().optional(),
    })
    .refine(
      (b) => (b.bucketName === undefined) !== (b.bucketRef === undefined),
      "set exactly one of bucketName or bucketRef",
    ),
  z
    .object({
      type: z.literal("d1"),
      name: z.string(),
      databaseId: z.string().optional(),
      databaseRef: z.string().optional(),
    })
    .refine(
      (b) => (b.databaseId === undefined) !== (b.databaseRef === undefined),
      "set exactly one of databaseId or databaseRef",
    ),
  z.object({ type: z.literal("plain_text"), name: z.string(), text: z.string() }),
  z.object({ type: z.literal("secret_text"), name: z.string(), valueFrom: SecretRefSchema }),
  z.object({ type: z.literal("json"), name: z.string(), json: z.unknown() }),
  z.object({
    type: z.literal("service"),
    name: z.string(),
    service: z.string(),
    environment: z.string().optional(),
  }),
  z.object({ type: z.literal("queue"), name: z.string(), queueName: z.string() }),
  z.object({
    type: z.literal("durable_object_namespace"),
    name: z.string(),
    className: z.string(),
    scriptName: z.string().optional(),
  }),
  z.object({ type: z.literal("analytics_engine"), name: z.string(), dataset: z.string() }),
]);
export type WorkerBinding = z.infer<typeof BindingSchema>;

const ScriptSourceSchema = z.discriminatedUnion("type", [
  /** Directory or file in the config repository, relative to the manifest file. */
  z.object({ type: z.literal("gitPath"), path: z.string().min(1), main: z.string().optional() }),
  /** Pre-built bundle published by CI, verified by sha256. */
  z.object({
    type: z.literal("artifact"),
    url: z.url({ protocol: /^https$/ }),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    main: z.string().optional(),
  }),
  z.object({ type: z.literal("inline"), content: z.string(), main: z.string().optional() }),
  /** Script is deployed elsewhere (e.g. `wrangler deploy` in CI); only settings and routes are managed. */
  z.object({ type: z.literal("external") }),
]);

export const WorkerSpecSchema = z.object({
  /** Script name. Defaults to metadata.name. */
  name: z.string().min(1).max(63).optional(),
  scriptSource: ScriptSourceSchema,
  compatibilityDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  compatibilityFlags: z.array(z.string()).default([]),
  bindings: z.array(BindingSchema).default([]),
  routes: z
    .array(
      z.object({
        pattern: z.string().min(1),
        /** Zone of the route; inferred from the hostname when omitted. */
        zone: z.string().optional(),
      }),
    )
    .default([]),
});
export type WorkerSpec = z.infer<typeof WorkerSpecSchema>;

// ---------------------------------------------------------------- live types

interface ApiBinding {
  type: string;
  name: string;
  [key: string]: unknown;
}

interface ScriptSummary {
  /** Script name. */
  id: string;
  /** Hash of the script content. */
  etag?: string;
  modified_on?: string;
}

interface ScriptSettings {
  bindings?: ApiBinding[];
  compatibility_date?: string;
  compatibility_flags?: string[];
}

interface ApiRoute {
  id: string;
  pattern: string;
  script?: string | null;
}

interface LiveRoute extends ApiRoute {
  zoneId: string;
  zoneName: string;
}

export interface WorkerLive {
  script: ScriptSummary;
  settings: ScriptSettings;
}

// ---------------------------------------------------------------- script content

interface ScriptModule {
  name: string;
  bytes: Uint8Array;
}

interface ResolvedScript {
  main: string;
  modules: ScriptModule[];
  contentHash: string;
}

/**
 * Part content types by extension. The upload API accepts only JavaScript,
 * Python, wasm, text/plain, octet-stream and source-map parts (no JSON), and
 * the extensions follow wrangler's default module rules.
 */
const moduleTypes: Record<string, string> = {
  js: "application/javascript+module",
  mjs: "application/javascript+module",
  cjs: "application/javascript",
  wasm: "application/wasm",
  txt: "text/plain",
  html: "text/plain",
  sql: "text/plain",
  map: "application/source-map",
  bin: "application/octet-stream",
};

function extensionOf(name: string): string {
  return name.slice(name.lastIndexOf(".") + 1).toLowerCase();
}

function joinPath(base: string, relative: string): string {
  const parts = relative.startsWith("/") ? [] : base.split("/").filter((p) => p && p !== ".");
  for (const segment of relative.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) throw new Error(`path ${relative} escapes the repository root`);
      parts.pop();
    } else parts.push(segment);
  }
  return parts.join("/");
}

function dirnameOf(file: string): string {
  return file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "";
}

async function contentHashOf(main: string, modules: ScriptModule[]): Promise<string> {
  const entries = await Promise.all(
    sortBy(modules, (m) => m.name).map(async (m) => [m.name, await sha256Hex(m.bytes)]),
  );
  return `sha256:${await sha256Hex(stableStringify({ main, modules: entries }))}`;
}

function detectMain(modules: ScriptModule[], explicit?: string): string {
  if (explicit) {
    if (!modules.some((m) => m.name === explicit))
      throw new Error(`main module ${explicit} not found in script source`);
    return explicit;
  }
  for (const candidate of ["index.js", "worker.js", "_worker.js", "index.mjs", "main.js"]) {
    if (modules.some((m) => m.name === candidate)) return candidate;
  }
  const js = modules.filter((m) => ["js", "mjs"].includes(extensionOf(m.name)));
  if (js.length === 1 && js[0]) return js[0].name;
  throw new Error("cannot detect the main module; set scriptSource.main");
}

const scriptCache = new WeakMap<object, Promise<ResolvedScript | null>>();

/** Resolves (and memoizes per parsed spec) the script modules declared by scriptSource. */
function resolveScript(input: CfInput<WorkerSpec>): Promise<ResolvedScript | null> {
  const cached = scriptCache.get(input.spec);
  if (cached) return cached;
  const promise = loadScript(input);
  scriptCache.set(input.spec, promise);
  return promise;
}

async function loadScript(input: CfInput<WorkerSpec>): Promise<ResolvedScript | null> {
  const source = input.spec.scriptSource;
  const encoder = new TextEncoder();
  let modules: ScriptModule[];
  let explicitMain: string | undefined;
  switch (source.type) {
    case "external":
      return null;
    case "inline":
      explicitMain = source.main ?? "index.js";
      modules = [{ name: explicitMain, bytes: encoder.encode(source.content) }];
      break;
    case "artifact": {
      const response = await input.ctx.fetch(source.url);
      if (!response.ok)
        throw new Error(`downloading ${source.url} failed with HTTP ${response.status}`);
      const bytes = new Uint8Array(await response.arrayBuffer());
      const digest = await sha256Hex(bytes);
      if (digest !== source.sha256)
        throw new Error(`artifact sha256 mismatch: expected ${source.sha256}, got ${digest}`);
      explicitMain =
        source.main ?? (source.url.split(/[?#]/)[0] ?? "").split("/").pop() ?? "index.js";
      modules = [{ name: explicitMain, bytes }];
      break;
    }
    case "gitPath": {
      const reader = input.ctx.source;
      if (!reader) throw new Error("scriptSource.gitPath requires a Git source snapshot");
      const target = joinPath(dirnameOf(input.manifest.origin.file), source.path);
      const files = (await reader.listFiles(target)).filter((f) => extensionOf(f) in moduleTypes);
      if (files.length === 0) {
        const bytes = await reader.readFile(target).catch(() => null);
        if (!bytes) throw new Error(`no script modules found at ${target}`);
        const name = target.split("/").pop() ?? "index.js";
        modules = [{ name, bytes }];
        explicitMain = name;
      } else {
        modules = await Promise.all(
          files.map(async (file) => ({
            name: file.slice(target.length).replace(/^\/+/, ""),
            bytes: await reader.readFile(file),
          })),
        );
        explicitMain = source.main;
      }
      break;
    }
  }
  const main = detectMain(modules, explicitMain);
  return { main, modules, contentHash: await contentHashOf(main, modules) };
}

// ---------------------------------------------------------------- bindings

const bindingFieldMap: Record<string, Record<string, string>> = {
  kv_namespace: { namespace_id: "namespaceId" },
  r2_bucket: { bucket_name: "bucketName", jurisdiction: "jurisdiction" },
  d1: { id: "databaseId", database_id: "databaseId" },
  plain_text: { text: "text" },
  json: { json: "json" },
  service: { service: "service", environment: "environment" },
  queue: { queue_name: "queueName" },
  durable_object_namespace: { class_name: "className", script_name: "scriptName" },
  analytics_engine: { dataset: "dataset" },
};

/** Canonical binding (camelCase, secrets reduced to a hash) used on both sides of the diff. */
function canonicalLiveBinding(binding: ApiBinding, secretHashes: Record<string, Json>): JsonObject {
  const out: JsonObject = { type: binding.type, name: binding.name };
  if (binding.type === "secret_text") {
    out.valueHash = secretHashes[binding.name] ?? "unknown";
    return out;
  }
  const map = bindingFieldMap[binding.type];
  for (const [key, value] of Object.entries(binding)) {
    if (key === "type" || key === "name" || value === undefined || value === null) continue;
    out[map?.[key] ?? key] = toJson(value);
  }
  return out;
}

async function secretValue(ctx: CloudflareContext, name: string, ref: SecretRef): Promise<string> {
  const value = await ctx.secrets.resolve(ref);
  if (value === undefined)
    throw new Error(
      `secret for binding ${name} is not available (${ref.env ? `env ${ref.env}` : `secret ${ref.secret}`})`,
    );
  return value;
}

async function secretHash(value: string): Promise<string> {
  return `sha256:${(await sha256Hex(value)).slice(0, 16)}`;
}

type RefMode = "placeholder" | "require";

async function resolveBinding(
  input: CfInput<WorkerSpec>,
  binding: WorkerBinding,
  mode: RefMode,
): Promise<{ canonical: JsonObject; api: ApiBinding }> {
  const ref = (kind: string, name: string) =>
    mode === "require" ? input.refs.require(kind, name) : input.refs.placeholder(kind, name);
  switch (binding.type) {
    case "kv_namespace": {
      const id = binding.namespaceId ?? ref("KVNamespace", binding.namespaceRef as string);
      return {
        canonical: { type: binding.type, name: binding.name, namespaceId: id },
        api: { type: binding.type, name: binding.name, namespace_id: id },
      };
    }
    case "r2_bucket": {
      const bucket =
        binding.bucketName ?? r2BucketName(ref("R2Bucket", binding.bucketRef as string));
      const canonical: JsonObject = { type: binding.type, name: binding.name, bucketName: bucket };
      const api: ApiBinding = { type: binding.type, name: binding.name, bucket_name: bucket };
      if (binding.jurisdiction) {
        canonical.jurisdiction = binding.jurisdiction;
        api.jurisdiction = binding.jurisdiction;
      }
      return { canonical, api };
    }
    case "d1": {
      const id = binding.databaseId ?? ref("D1Database", binding.databaseRef as string);
      return {
        canonical: { type: "d1", name: binding.name, databaseId: id },
        api: { type: "d1", name: binding.name, database_id: id },
      };
    }
    case "plain_text":
      return { canonical: { ...binding }, api: { ...binding } };
    case "json":
      return {
        canonical: { type: "json", name: binding.name, json: toJson(binding.json) },
        api: { type: "json", name: binding.name, json: binding.json },
      };
    case "secret_text": {
      const value = await secretValue(input.ctx, binding.name, binding.valueFrom);
      return {
        canonical: { type: binding.type, name: binding.name, valueHash: await secretHash(value) },
        api: { type: binding.type, name: binding.name, text: value },
      };
    }
    case "service": {
      const canonical: JsonObject = {
        type: binding.type,
        name: binding.name,
        service: binding.service,
      };
      if (binding.environment) canonical.environment = binding.environment;
      return {
        canonical,
        api: {
          type: binding.type,
          name: binding.name,
          service: binding.service,
          environment: binding.environment,
        },
      };
    }
    case "queue":
      return {
        canonical: { type: binding.type, name: binding.name, queueName: binding.queueName },
        api: { type: binding.type, name: binding.name, queue_name: binding.queueName },
      };
    case "durable_object_namespace": {
      const canonical: JsonObject = {
        type: binding.type,
        name: binding.name,
        className: binding.className,
      };
      if (binding.scriptName) canonical.scriptName = binding.scriptName;
      return {
        canonical,
        api: {
          type: binding.type,
          name: binding.name,
          class_name: binding.className,
          script_name: binding.scriptName,
        },
      };
    }
    case "analytics_engine":
      return { canonical: { ...binding }, api: { ...binding } };
  }
}

function sortBindings<T extends { name: string }>(bindings: T[]): T[] {
  return sortBy(bindings, (b) => b.name);
}

// ---------------------------------------------------------------- routes

interface DesiredRoute {
  pattern: string;
  zoneId: string;
  zoneName: string;
}

async function desiredRoutes(input: CfInput<WorkerSpec>): Promise<DesiredRoute[]> {
  const routes = await Promise.all(
    input.spec.routes.map(async (route) => {
      const zone = route.zone
        ? await input.ctx.zones.byName(route.zone)
        : await input.ctx.zones.forHostname(route.pattern.split("/")[0] ?? "");
      if (!zone)
        throw new Error(`cannot infer the zone of route ${route.pattern}; set routes[].zone`);
      return { pattern: route.pattern, zoneId: zone.id, zoneName: zone.name };
    }),
  );
  return sortBy(routes, (r) => r.pattern);
}

function listZoneRoutes(ctx: CloudflareContext, zoneId: string): Promise<ApiRoute[]> {
  return ctx.inventory.get(`routes:${zoneId}`, () =>
    ctx.client.list<ApiRoute>(`/zones/${zoneId}/workers/routes`, { pagination: "none" }),
  );
}

async function liveRoutes(
  ctx: CloudflareContext,
  script: string,
  zones: Map<string, string>,
): Promise<LiveRoute[]> {
  const all = await Promise.all(
    [...zones].map(async ([zoneId, zoneName]) =>
      (await listZoneRoutes(ctx, zoneId))
        .filter((r) => r.script === script)
        .map((r) => ({ ...r, zoneId, zoneName })),
    ),
  );
  return sortBy(all.flat(), (r) => r.pattern);
}

function recordRouteZones(attributes: Record<string, Json> | undefined): Map<string, string> {
  const zones = new Map<string, string>();
  const value = attributes?.routeZones;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [id, name] of Object.entries(value))
      if (typeof name === "string") zones.set(id, name);
  }
  return zones;
}

// ---------------------------------------------------------------- helpers

function scriptName(input: CfInput<WorkerSpec>): string {
  return input.spec.name ?? input.manifest.metadata.name;
}

function listScripts(ctx: CloudflareContext): Promise<ScriptSummary[]> {
  return ctx.inventory.get(`workers:${ctx.accountId}`, () =>
    ctx.client.list<ScriptSummary>(`/accounts/${ctx.accountId}/workers/scripts`, {
      pagination: "none",
    }),
  );
}

async function loadWorker(
  ctx: CloudflareContext,
  name: string,
): Promise<LiveObject<WorkerLive> | null> {
  const script = (await listScripts(ctx)).find((s) => s.id === name);
  if (!script) return null;
  const settings = await ctx.inventory.get(`worker-settings:${ctx.accountId}:${name}`, () =>
    ctx.client.request<ScriptSettings>(
      "GET",
      `/accounts/${ctx.accountId}/workers/scripts/${name}/settings`,
    ),
  );
  return {
    externalId: name,
    scopeId: ctx.accountId,
    scopeName: "account",
    raw: { script, settings },
  };
}

function invalidateWorker(ctx: CloudflareContext, name: string): void {
  ctx.inventory.invalidate(`workers:${ctx.accountId}`);
  ctx.inventory.invalidate(`worker-settings:${ctx.accountId}:${name}`);
}

async function apiBindings(
  input: CfInput<WorkerSpec>,
): Promise<{ api: ApiBinding[]; secretHashes: Record<string, Json> }> {
  const resolved = await Promise.all(
    input.spec.bindings.map((b) => resolveBinding(input, b, "require")),
  );
  const secretHashes: Record<string, Json> = {};
  for (const { canonical, api } of resolved) {
    if (canonical.type === "secret_text") secretHashes[api.name] = canonical.valueHash ?? null;
  }
  return { api: resolved.map((r) => r.api), secretHashes };
}

function metadataJson(
  input: CfInput<WorkerSpec>,
  bindings: ApiBinding[],
  main?: string,
): Record<string, unknown> {
  return {
    ...(main ? { main_module: main } : {}),
    compatibility_date: input.spec.compatibilityDate,
    compatibility_flags: input.spec.compatibilityFlags,
    bindings,
  };
}

async function uploadScript(
  input: CfInput<WorkerSpec>,
  script: ResolvedScript,
  bindings: ApiBinding[],
): Promise<void> {
  const form = new FormData();
  form.set(
    "metadata",
    new Blob([JSON.stringify(metadataJson(input, bindings, script.main))], {
      type: "application/json",
    }),
  );
  for (const module of script.modules) {
    const type = moduleTypes[extensionOf(module.name)] ?? "application/octet-stream";
    form.set(
      module.name,
      new Blob([module.bytes as Uint8Array<ArrayBuffer>], { type }),
      module.name,
    );
  }
  await input.ctx.client.request(
    "PUT",
    `/accounts/${input.ctx.accountId}/workers/scripts/${scriptName(input)}`,
    { form },
  );
}

async function patchSettings(input: CfInput<WorkerSpec>, bindings: ApiBinding[]): Promise<void> {
  const form = new FormData();
  form.set(
    "settings",
    new Blob([JSON.stringify(metadataJson(input, bindings))], { type: "application/json" }),
  );
  await input.ctx.client.request(
    "PATCH",
    `/accounts/${input.ctx.accountId}/workers/scripts/${scriptName(input)}/settings`,
    { form },
  );
}

async function reconcileRoutes(
  input: CfInput<WorkerSpec>,
  current: LiveRoute[],
): Promise<Map<string, string>> {
  const { ctx } = input;
  const name = scriptName(input);
  const wanted = await desiredRoutes(input);
  const zones = new Map(wanted.map((r) => [r.zoneId, r.zoneName]));
  for (const route of wanted) {
    if (current.some((r) => r.pattern === route.pattern && r.zoneId === route.zoneId)) continue;
    const existing = (await listZoneRoutes(ctx, route.zoneId)).find(
      (r) => r.pattern === route.pattern,
    );
    if (existing?.script && existing.script !== name) {
      throw new Error(`route ${route.pattern} is already bound to Worker ${existing.script}`);
    }
    if (existing) {
      await ctx.client.request("PUT", `/zones/${route.zoneId}/workers/routes/${existing.id}`, {
        body: { pattern: route.pattern, script: name },
      });
    } else {
      await ctx.client.request("POST", `/zones/${route.zoneId}/workers/routes`, {
        body: { pattern: route.pattern, script: name },
      });
    }
    ctx.inventory.invalidate(`routes:${route.zoneId}`);
  }
  for (const route of current) {
    if (wanted.some((r) => r.pattern === route.pattern && r.zoneId === route.zoneId)) continue;
    await deleteIgnoringNotFound(() =>
      ctx.client.request("DELETE", `/zones/${route.zoneId}/workers/routes/${route.id}`),
    );
    ctx.inventory.invalidate(`routes:${route.zoneId}`);
  }
  return zones;
}

async function apply(
  input: CfInput<WorkerSpec>,
  live: LiveObject<WorkerLive> | null,
  fields: Set<string> | "all",
) {
  const { ctx } = input;
  const name = scriptName(input);
  const script = await resolveScript(input);
  const { api, secretHashes } = await apiBindings(input);
  const touches = (field: string) => fields === "all" || fields.has(field);

  if (!script) {
    if (!live)
      throw new Error(
        `Worker ${name} does not exist; scriptSource.type=external expects CI to deploy it first`,
      );
    if (touches("bindings") || touches("compatibilityDate") || touches("compatibilityFlags"))
      await patchSettings(input, api);
  } else if (!live || touches("contentHash")) {
    await uploadScript(input, script, api);
  } else if (touches("bindings") || touches("compatibilityDate") || touches("compatibilityFlags")) {
    await patchSettings(input, api);
  }
  invalidateWorker(ctx, name);

  const previousZones = recordRouteZones(input.record?.attributes);
  const routeZones = new Map([
    ...previousZones,
    ...(await desiredRoutes(input)).map((r) => [r.zoneId, r.zoneName] as const),
  ]);
  const current = await liveRoutes(ctx, name, routeZones);
  const zones = await reconcileRoutes(input, current);

  const updated = await loadWorker(ctx, name);
  if (!updated) throw new Error(`Worker ${name} is not visible after deployment`);
  const attributes: Record<string, Json> = {
    etag: updated.raw.script.etag ?? null,
    secretHashes,
    routeZones: Object.fromEntries(zones),
  };
  if (script) attributes.contentHash = script.contentHash;
  return { live: updated, attributes };
}

// ---------------------------------------------------------------- handler

export const workerHandler = defineCloudflareHandler<WorkerSpec, WorkerLive>({
  kind: "Worker",
  description: "Workers script (modules, bindings, compatibility settings and routes)",
  schema: WorkerSpecSchema,
  order: 60,
  deletable: true,
  scopeOf: () => "account",
  zonesOf: (spec) => spec.routes.flatMap((r) => (r.zone ? [r.zone] : [])),
  dependencies: (spec) =>
    spec.bindings.flatMap((b) => {
      if (b.type === "kv_namespace" && b.namespaceRef)
        return [{ kind: "KVNamespace", name: b.namespaceRef }];
      if (b.type === "r2_bucket" && b.bucketRef) return [{ kind: "R2Bucket", name: b.bucketRef }];
      if (b.type === "d1" && b.databaseRef) return [{ kind: "D1Database", name: b.databaseRef }];
      return [];
    }),

  get: (record, ctx) => loadWorker(ctx, record.externalId),
  find: (input) => loadWorker(input.ctx, scriptName(input)),

  async desired(input) {
    const script = await resolveScript(input);
    const bindings = await Promise.all(
      input.spec.bindings.map((b) => resolveBinding(input, b, "placeholder")),
    );
    const state: JsonObject = {
      name: scriptName(input),
      compatibilityDate: input.spec.compatibilityDate,
      compatibilityFlags: [...input.spec.compatibilityFlags].sort(),
      bindings: sortBindings(bindings.map((b) => b.canonical as JsonObject & { name: string })),
      routes: (await desiredRoutes(input)).map((r) => ({ pattern: r.pattern, zone: r.zoneName })),
    };
    if (script) state.contentHash = script.contentHash;
    return state;
  },

  async observe(live, input) {
    const { raw } = live;
    const attributes =
      input.record?.externalId === live.externalId ? input.record.attributes : undefined;
    const secretHashes = (attributes?.secretHashes ?? {}) as Record<string, Json>;
    const zones = recordRouteZones(attributes);
    for (const route of await desiredRoutes(input)) zones.set(route.zoneId, route.zoneName);
    const routes = await liveRoutes(input.ctx, live.externalId, zones);
    const state: JsonObject = {
      name: raw.script.id,
      compatibilityDate: raw.settings.compatibility_date ?? null,
      compatibilityFlags: [...(raw.settings.compatibility_flags ?? [])].sort(),
      bindings: sortBindings(
        (raw.settings.bindings ?? []).map(
          (b) => canonicalLiveBinding(b, secretHashes) as JsonObject & { name: string },
        ),
      ),
      routes: routes.map((r) => ({ pattern: r.pattern, zone: r.zoneName })),
    };
    if (input.spec.scriptSource.type !== "external") {
      // Downloading content to compare is costly, so drift is detected through the
      // etag (a hash of the script content): same etag as our last deploy ⇒ same content.
      const etag = raw.script.etag ?? "unknown";
      state.contentHash =
        attributes?.etag === etag && typeof attributes.contentHash === "string"
          ? attributes.contentHash
          : `unknown (etag ${etag})`;
    }
    return state;
  },

  create: (input) => apply(input, null, "all"),
  update: (live, input, changes) =>
    apply(input, live, changes.length > 0 ? changedFields(changes) : "all"),

  async delete(record, ctx) {
    const zones = recordRouteZones(record.attributes);
    for (const route of await liveRoutes(ctx, record.externalId, zones)) {
      await deleteIgnoringNotFound(() =>
        ctx.client.request("DELETE", `/zones/${route.zoneId}/workers/routes/${route.id}`),
      );
      ctx.inventory.invalidate(`routes:${route.zoneId}`);
    }
    await deleteIgnoringNotFound(() =>
      ctx.client.request(
        "DELETE",
        `/accounts/${ctx.accountId}/workers/scripts/${record.externalId}`,
        { query: { force: true } },
      ),
    );
    invalidateWorker(ctx, record.externalId);
  },
});
