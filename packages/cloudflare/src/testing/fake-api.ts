import { sha256Hex } from "@flare-cd/core";

type Obj = Record<string, unknown>;

interface FakeZone {
  id: string;
  name: string;
  status: string;
  account: { id: string };
}

interface FakeScript {
  id: string;
  etag: string;
  modified_on: string;
  modules: Record<string, string>;
  settings: { bindings: Obj[]; compatibility_date?: string; compatibility_flags?: string[] };
}

export interface FakeState {
  zones: FakeZone[];
  dnsRecords: Map<string, Obj[]>;
  zoneSettings: Map<string, Obj>;
  rulesets: Map<string, Obj & { id: string; base: string }>;
  scripts: Map<string, FakeScript>;
  routes: Map<string, Obj[]>;
  kv: Obj[];
  r2: Obj[];
  d1: Obj[];
  accessPolicies: Obj[];
  accessApps: Obj[];
  pages: Map<string, Obj & { domains: Obj[] }>;
}

interface RouteContext {
  params: string[];
  url: URL;
  request: Request;
  body: () => Promise<Obj>;
}

type RouteHandler = (ctx: RouteContext) => Promise<Response> | Response;

const defaultZoneSettings: Obj = {
  ssl: "flexible",
  always_use_https: "off",
  min_tls_version: "1.0",
  automatic_https_rewrites: "off",
  security_level: "medium",
  browser_cache_ttl: 14_400,
  http3: "on",
};

function safeJson(text: string): Obj | null {
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Obj)
      : null;
  } catch {
    return null;
  }
}

function safeUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function ok(result: unknown, info?: Obj): Response {
  return Response.json({
    success: true,
    errors: [],
    messages: [],
    result,
    ...(info ? { result_info: info } : {}),
  });
}

function fail(status: number, code: number, message: string): Response {
  return Response.json(
    { success: false, errors: [{ code, message }], messages: [], result: null },
    { status },
  );
}

interface PageLimits {
  /** Documented `per_page` default. */
  def: number;
  /** Documented `per_page` maximum. */
  max: number;
  min?: number;
  /** Whether `result_info.total_pages` is part of the documented response. */
  totalPages?: boolean;
}

/**
 * Offset pagination. Out-of-range `per_page` values are rejected (the real
 * API's exact behaviour is undocumented) so tests catch requests above the
 * documented maximum.
 */
function paginate(items: unknown[], url: URL, limits: PageLimits): Response {
  const perPage = Number(url.searchParams.get("per_page") ?? limits.def);
  const page = Number(url.searchParams.get("page") ?? 1);
  if (perPage > limits.max || perPage < (limits.min ?? 1))
    return fail(400, 1004, `per_page must be between ${limits.min ?? 1} and ${limits.max}`);
  const info: Obj = {
    page,
    per_page: perPage,
    count: Math.min(perPage, Math.max(0, items.length - (page - 1) * perPage)),
    total_count: items.length,
  };
  if (limits.totalPages !== false) info.total_pages = Math.ceil(items.length / perPage);
  return ok(items.slice((page - 1) * perPage, page * perPage), info);
}

/** Cursor pagination with an opaque offset token. */
function cursorPage(
  items: unknown[],
  url: URL,
  limits: { def: number; max: number },
): { page: unknown[]; next?: string; perPage: number } | Response {
  const perPage = Number(url.searchParams.get("per_page") ?? limits.def);
  if (perPage > limits.max || perPage < 1)
    return fail(400, 1004, `per_page must be between 1 and ${limits.max}`);
  const cursor = url.searchParams.get("cursor");
  const offset = cursor ? Number(atob(cursor)) : 0;
  if (!Number.isInteger(offset) || offset < 0) return fail(400, 1004, "invalid cursor");
  const end = offset + perPage;
  return {
    page: items.slice(offset, end),
    next: end < items.length ? btoa(String(end)) : undefined,
    perPage,
  };
}

/** Workers upload part content types accepted by the API. */
const uploadContentTypes = new Set([
  "application/javascript+module",
  "text/javascript+module",
  "application/javascript",
  "text/javascript",
  "text/x-python",
  "text/x-python-requirement",
  "application/wasm",
  "text/plain",
  "application/octet-stream",
  "application/source-map",
]);

/** JSON form parts may be plain strings (wrangler) or application/json blobs. */
async function jsonPart(value: string | Blob | null): Promise<Obj | null> {
  if (typeof value === "string") return safeJson(value);
  if (value instanceof Blob) return safeJson(await value.text());
  return null;
}

/**
 * In-memory implementation of the subset of the Cloudflare v4 API used by
 * flare-cd. Backs the test-suite and the controller's demo mode.
 */
export class FakeCloudflare {
  readonly accountId: string;
  readonly state: FakeState;
  readonly requests: { method: string; path: string }[] = [];
  readonly #routes: { method: string; pattern: RegExp; handler: RouteHandler }[] = [];
  readonly #failures: { method: string; pattern: RegExp; status: number; times: number }[] = [];
  #seq = 0;

  constructor(options: { accountId?: string; zones?: string[] } = {}) {
    this.accountId = options.accountId ?? "acc0000000000000000000000000000001";
    this.state = {
      zones: [],
      dnsRecords: new Map(),
      zoneSettings: new Map(),
      rulesets: new Map(),
      scripts: new Map(),
      routes: new Map(),
      kv: [],
      r2: [],
      d1: [],
      accessPolicies: [],
      accessApps: [],
      pages: new Map(),
    };
    for (const zone of options.zones ?? []) this.addZone(zone);
    this.#register();
  }

  id(prefix = ""): string {
    this.#seq++;
    return `${prefix}${this.#seq.toString(16).padStart(32 - prefix.length, "0")}`;
  }

  addZone(name: string): FakeZone {
    const zone: FakeZone = {
      id: this.id("z"),
      name,
      status: "active",
      account: { id: this.accountId },
    };
    this.state.zones.push(zone);
    this.state.dnsRecords.set(zone.id, []);
    this.state.zoneSettings.set(zone.id, { ...defaultZoneSettings });
    this.state.routes.set(zone.id, []);
    return zone;
  }

  zone(name: string): FakeZone {
    const zone = this.state.zones.find((z) => z.name === name);
    if (!zone) throw new Error(`fake zone ${name} not found`);
    return zone;
  }

  /** Makes the next `times` requests matching method + path regex fail with `status`. */
  failNext(method: string, pattern: RegExp, status = 500, times = 1): void {
    this.#failures.push({ method, pattern, status, times });
  }

  /** `fetch`-compatible entry point. */
  readonly fetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = safeUrl(request.url);
    if (!url) return fail(400, 10_400, "invalid URL");
    const path = url.pathname.replace(/^\/client\/v4/, "");
    this.requests.push({ method: request.method, path });
    const failure = this.#failures.find(
      (f) => f.times > 0 && f.method === request.method && f.pattern.test(path),
    );
    if (failure) {
      failure.times--;
      return fail(failure.status, 10_000 + failure.status, "injected failure");
    }
    for (const route of this.#routes) {
      if (route.method !== request.method) continue;
      const match = route.pattern.exec(path);
      if (!match) continue;
      const body = async (): Promise<Obj> => {
        const text = await request.clone().text();
        if (!text) return {};
        const parsed = safeJson(text);
        if (!parsed) throw new Error("request body is not a JSON object");
        return parsed;
      };
      return route.handler({
        params: match.slice(1).map((p) => decodeURIComponent(p)),
        url,
        request,
        body,
      });
    }
    return fail(404, 7003, `No route for ${request.method} ${path}`);
  };

  #on(method: string, path: string, handler: RouteHandler): void {
    const pattern = new RegExp(`^${path.replaceAll(":id", "([^/]+)")}$`);
    this.#routes.push({ method, pattern, handler });
  }

  #zoneOr404(id: string | undefined): FakeZone | undefined {
    return this.state.zones.find((z) => z.id === id);
  }

  #register(): void {
    const s = this.state;
    const now = () => new Date().toISOString();

    // Zones
    this.#on("GET", "/zones", ({ url }) => {
      const name = url.searchParams.get("name");
      const account = url.searchParams.get("account.id");
      return paginate(
        s.zones.filter((z) => (!name || z.name === name) && (!account || z.account.id === account)),
        url,
        { def: 20, max: 50, min: 5 },
      );
    });

    // DNS
    this.#on("GET", "/zones/:id/dns_records", ({ params, url }) => {
      const records = s.dnsRecords.get(params[0] ?? "");
      return records
        ? paginate(records, url, { def: 100, max: 5_000_000 })
        : fail(404, 7003, "zone not found");
    });
    this.#on("POST", "/zones/:id/dns_records", async ({ params, body }) => {
      const zone = this.#zoneOr404(params[0]);
      if (!zone) return fail(404, 7003, "zone not found");
      const input = await body();
      const record: Obj = {
        id: this.id("d"),
        zone_id: zone.id,
        zone_name: zone.name,
        proxied: false,
        ttl: 1,
        tags: [],
        comment: null,
        ...input,
      };
      if (record.comment === "") record.comment = null;
      s.dnsRecords.get(zone.id)?.push(record);
      return ok(record);
    });
    // PUT overwrites the record (omitted fields fall back to defaults); PATCH merges.
    for (const method of ["PUT", "PATCH"]) {
      this.#on(method, "/zones/:id/dns_records/:id", async ({ params, body }) => {
        const records = s.dnsRecords.get(params[0] ?? "") ?? [];
        const index = records.findIndex((r) => r.id === params[1]);
        const current = records[index];
        if (!current) return fail(404, 81044, "Record does not exist.");
        const input = await body();
        const base: Obj =
          method === "PUT"
            ? {
                id: current.id,
                zone_id: current.zone_id,
                zone_name: current.zone_name,
                proxied: false,
                ttl: 1,
                tags: [],
                comment: null,
                settings: {},
              }
            : current;
        const record: Obj = { ...base, ...input, id: params[1] };
        if (record.comment === "") record.comment = null;
        records[index] = record;
        return ok(record);
      });
    }
    this.#on("DELETE", "/zones/:id/dns_records/:id", ({ params }) => {
      const records = s.dnsRecords.get(params[0] ?? "") ?? [];
      const index = records.findIndex((r) => r.id === params[1]);
      if (index < 0) return fail(404, 81044, "Record does not exist.");
      records.splice(index, 1);
      return ok({ id: params[1] });
    });

    // Zone settings (the deprecated "all settings" GET is intentionally absent).
    this.#on("GET", "/zones/:id/settings/:id", ({ params }) => {
      const settings = s.zoneSettings.get(params[0] ?? "");
      if (!settings) return fail(404, 7003, "zone not found");
      const id = params[1] ?? "";
      if (!(id in settings)) return fail(404, 1003, "Invalid or missing zone setting");
      return ok({ id, value: settings[id], editable: true, modified_on: null });
    });
    this.#on("PATCH", "/zones/:id/settings/:id", async ({ params, body }) => {
      const settings = s.zoneSettings.get(params[0] ?? "");
      if (!settings) return fail(404, 7003, "zone not found");
      const id = params[1] ?? "";
      if (!(id in settings)) return fail(404, 1003, "Invalid or missing zone setting");
      const { value } = await body();
      settings[id] = value;
      return ok({ id, value, editable: true, modified_on: now() });
    });

    // Rulesets (zone and account scope)
    for (const scope of ["zones", "accounts"]) {
      const base = (id: string) => `/${scope}/${id}`;
      this.#on("GET", `/${scope}/:id/rulesets`, ({ params, url }) => {
        const all = [...s.rulesets.values()]
          .filter((r) => r.base === base(params[0] ?? ""))
          .map(({ rules: _rules, base: _base, ...rest }) => rest);
        const page = cursorPage(all, url, { def: 50, max: 50 });
        if (page instanceof Response) return page;
        return ok(page.page, page.next ? { cursors: { after: page.next } } : undefined);
      });
      this.#on("GET", `/${scope}/:id/rulesets/phases/:id/entrypoint`, ({ params }) => {
        const found = [...s.rulesets.values()].find(
          (r) => r.base === base(params[0] ?? "") && r.phase === params[1] && r.kind !== "custom",
        );
        return found ? ok(this.#publicRuleset(found)) : fail(404, 10_003, "entrypoint not found");
      });
      this.#on("PUT", `/${scope}/:id/rulesets/phases/:id/entrypoint`, async ({ params, body }) => {
        const input = await body();
        const b = base(params[0] ?? "");
        const existing = [...s.rulesets.values()].find(
          (r) => r.base === b && r.phase === params[1] && r.kind !== "custom",
        );
        const ruleset = {
          id: existing?.id ?? this.id("r"),
          base: b,
          kind: scope === "zones" ? "zone" : "root",
          phase: params[1],
          name: input.name ?? "default",
          description: input.description ?? "",
          rules: this.#withRuleIds(input.rules),
          last_updated: now(),
        };
        s.rulesets.set(ruleset.id, ruleset);
        return ok(this.#publicRuleset(ruleset));
      });
      this.#on("POST", `/${scope}/:id/rulesets`, async ({ params, body }) => {
        const input = await body();
        const ruleset = {
          ...input,
          id: this.id("r"),
          base: base(params[0] ?? ""),
          rules: this.#withRuleIds(input.rules),
        };
        s.rulesets.set(ruleset.id, ruleset);
        return ok(this.#publicRuleset(ruleset));
      });
      this.#on("GET", `/${scope}/:id/rulesets/:id`, ({ params }) => {
        const found = s.rulesets.get(params[1] ?? "");
        return found && found.base === base(params[0] ?? "")
          ? ok(this.#publicRuleset(found))
          : fail(404, 10_003, "ruleset not found");
      });
      this.#on("PUT", `/${scope}/:id/rulesets/:id`, async ({ params, body }) => {
        const found = s.rulesets.get(params[1] ?? "");
        if (!found) return fail(404, 10_003, "ruleset not found");
        const input = await body();
        const ruleset = {
          ...found,
          ...input,
          id: found.id,
          base: found.base,
          rules: this.#withRuleIds(input.rules),
        };
        s.rulesets.set(found.id, ruleset);
        return ok(this.#publicRuleset(ruleset));
      });
      this.#on("DELETE", `/${scope}/:id/rulesets/:id`, ({ params }) =>
        s.rulesets.delete(params[1] ?? "")
          ? new Response(null, { status: 204 })
          : fail(404, 10_003, "ruleset not found"),
      );
    }

    const acct = `/accounts/:id`;

    // Workers scripts
    this.#on("GET", `${acct}/workers/scripts`, () =>
      ok([...s.scripts.values()].map(({ id, etag, modified_on }) => ({ id, etag, modified_on }))),
    );
    this.#on("PUT", `${acct}/workers/scripts/:id`, async ({ params, request }) => {
      const form = await request.formData();
      const metadata = await jsonPart(form.get("metadata"));
      if (!metadata) return fail(400, 10_021, "metadata part missing or not valid JSON");
      const modules: Record<string, string> = {};
      for (const [key, value] of form.entries()) {
        if (key === "metadata" || !(value instanceof Blob)) continue;
        const type = value.type.split(";")[0] ?? "";
        if (!uploadContentTypes.has(type))
          return fail(400, 10_021, `unsupported content type ${type} for part ${key}`);
        modules[key] = await value.text();
      }
      const invalid = this.#invalidBinding(metadata.bindings);
      if (invalid) return fail(400, 10_021, invalid);
      const main = typeof metadata.main_module === "string" ? metadata.main_module : "";
      if (!modules[main]) return fail(400, 10_021, `main module ${main} missing`);
      const script: FakeScript = {
        id: params[1] ?? "",
        etag: await sha256Hex(JSON.stringify(modules) + this.id()),
        modified_on: now(),
        modules,
        settings: this.#settingsFrom(metadata),
      };
      s.scripts.set(script.id, script);
      return ok({ id: script.id, etag: script.etag, modified_on: script.modified_on });
    });
    this.#on("GET", `${acct}/workers/scripts/:id/settings`, ({ params }) => {
      const script = s.scripts.get(params[1] ?? "");
      return script ? ok(this.#publicSettings(script)) : fail(404, 10_007, "script not found");
    });
    this.#on("PATCH", `${acct}/workers/scripts/:id/settings`, async ({ params, request }) => {
      const script = s.scripts.get(params[1] ?? "");
      if (!script) return fail(404, 10_007, "script not found");
      const settings = await jsonPart((await request.formData()).get("settings"));
      if (!settings) return fail(400, 10_021, "settings part missing or not valid JSON");
      const invalid = this.#invalidBinding(settings.bindings);
      if (invalid) return fail(400, 10_021, invalid);
      // PATCH semantics: only the fields present in `settings` change.
      script.settings = {
        ...script.settings,
        ...(settings.bindings !== undefined ? { bindings: settings.bindings as Obj[] } : {}),
        ...(settings.compatibility_date !== undefined
          ? { compatibility_date: settings.compatibility_date as string }
          : {}),
        ...(settings.compatibility_flags !== undefined
          ? { compatibility_flags: settings.compatibility_flags as string[] }
          : {}),
      };
      script.modified_on = now();
      return ok(this.#publicSettings(script));
    });
    this.#on("DELETE", `${acct}/workers/scripts/:id`, ({ params }) =>
      s.scripts.delete(params[1] ?? "")
        ? ok(null)
        : fail(404, 10_007, "This Worker does not exist on your account."),
    );

    // Worker routes
    this.#on("GET", "/zones/:id/workers/routes", ({ params }) =>
      ok(s.routes.get(params[0] ?? "") ?? []),
    );
    this.#on("POST", "/zones/:id/workers/routes", async ({ params, body }) => {
      const routes = s.routes.get(params[0] ?? "");
      if (!routes) return fail(404, 7003, "zone not found");
      const input = await body();
      if (routes.some((r) => r.pattern === input.pattern))
        return fail(409, 10_020, "duplicate route");
      const route = { id: this.id("w"), pattern: input.pattern, script: input.script };
      routes.push(route);
      return ok(route);
    });
    this.#on("PUT", "/zones/:id/workers/routes/:id", async ({ params, body }) => {
      const route = s.routes.get(params[0] ?? "")?.find((r) => r.id === params[1]);
      if (!route) return fail(404, 10_005, "route not found");
      Object.assign(route, await body());
      return ok(route);
    });
    this.#on("DELETE", "/zones/:id/workers/routes/:id", ({ params }) => {
      const routes = s.routes.get(params[0] ?? "") ?? [];
      const index = routes.findIndex((r) => r.id === params[1]);
      if (index < 0) return fail(404, 10_005, "route not found");
      routes.splice(index, 1);
      return ok({ id: params[1] });
    });

    // KV (result_info has no total_pages)
    this.#crud({
      path: `${acct}/storage/kv/namespaces`,
      items: s.kv,
      key: "id",
      create: (input) => ({ id: this.id("k"), title: input.title }),
      limits: { def: 20, max: 1000, totalPages: false },
      notFound: [404, 10_013, "namespace not found"],
    });

    // R2
    this.#on("GET", `${acct}/r2/buckets`, ({ request, url }) => {
      const jurisdiction = request.headers.get("cf-r2-jurisdiction") ?? "default";
      const all = s.r2
        .filter((b) => b.jurisdiction === jurisdiction)
        .map(({ jurisdiction: _j, ...b }) => b);
      const page = cursorPage(all, url, { def: 20, max: 1000 });
      if (page instanceof Response) return page;
      return ok(
        { buckets: page.page },
        {
          per_page: page.perPage,
          total_count: all.length,
          ...(page.next ? { cursor: page.next } : {}),
        },
      );
    });
    this.#on("POST", `${acct}/r2/buckets`, async ({ request, body }) => {
      const input = await body();
      const jurisdiction = request.headers.get("cf-r2-jurisdiction") ?? "default";
      if (s.r2.some((b) => b.name === input.name && b.jurisdiction === jurisdiction))
        return fail(409, 10_004, "bucket exists");
      const bucket = {
        name: input.name,
        // Bucket reads may report the location upper-cased.
        location: (typeof input.locationHint === "string"
          ? input.locationHint
          : "enam"
        ).toUpperCase(),
        storage_class: input.storageClass ?? "Standard",
        creation_date: now(),
        jurisdiction,
      };
      s.r2.push(bucket);
      const { jurisdiction: _j, ...rest } = bucket;
      return ok(rest);
    });
    this.#on("PATCH", `${acct}/r2/buckets/:id`, ({ params, request }) => {
      const jurisdiction = request.headers.get("cf-r2-jurisdiction") ?? "default";
      const bucket = s.r2.find((b) => b.name === params[1] && b.jurisdiction === jurisdiction);
      if (!bucket) return fail(404, 10_006, "The specified bucket does not exist.");
      const storageClass = request.headers.get("cf-r2-storage-class");
      if (storageClass !== "Standard" && storageClass !== "InfrequentAccess")
        return fail(400, 10_040, "cf-r2-storage-class header is required");
      bucket.storage_class = storageClass;
      return ok(bucket);
    });
    this.#on("DELETE", `${acct}/r2/buckets/:id`, ({ params, request }) => {
      const jurisdiction = request.headers.get("cf-r2-jurisdiction") ?? "default";
      const index = s.r2.findIndex((b) => b.name === params[1] && b.jurisdiction === jurisdiction);
      if (index < 0) return fail(404, 10_006, "The specified bucket does not exist.");
      s.r2.splice(index, 1);
      return ok({});
    });

    // D1 (result_info has no total_pages)
    this.#crud({
      path: `${acct}/d1/database`,
      items: s.d1,
      key: "uuid",
      create: (input) => ({
        uuid: this.id("1"),
        name: input.name,
        version: "production",
        created_at: now(),
      }),
      limits: { def: 1000, max: 10_000, min: 10, totalPages: false },
      notFound: [404, 7404, "database not found"],
      update: false,
    });

    // Access. The not-found error code is undocumented; clients rely on the 404 status.
    this.#crud({
      path: `${acct}/access/policies`,
      items: s.accessPolicies,
      key: "id",
      create: (input) => ({
        exclude: [],
        require: [],
        session_duration: "24h",
        ...input,
        id: this.id("p"),
        reusable: true,
      }),
      limits: { def: 100, max: 1000 },
      notFound: [404, 1000, "not found"],
    });
    this.#crud({
      path: `${acct}/access/apps`,
      items: s.accessApps,
      key: "id",
      create: (input) => ({
        type: "self_hosted",
        session_duration: "24h",
        app_launcher_visible: true,
        ...input,
        id: this.id("a"),
        policies: this.#expandPolicies(input.policies),
      }),
      limits: { def: 1000, max: 1000 },
      notFound: [404, 1000, "not found"],
    });

    // Pages
    this.#on("GET", `${acct}/pages/projects`, ({ url }) =>
      paginate(
        [...s.pages.values()].map(({ domains, ...p }) => ({
          ...p,
          domains: [...domains.map((d) => d.name), `${String(p.name)}.pages.dev`],
        })),
        url,
        { def: 10, max: 10 },
      ),
    );
    this.#on("POST", `${acct}/pages/projects`, async ({ body }) => {
      const input = await body();
      const name = String(input.name);
      if (s.pages.has(name)) return fail(409, 8_000_002, "project exists");
      const project = {
        id: this.id("g"),
        name,
        subdomain: `${name}.pages.dev`,
        ...input,
        domains: [],
      };
      s.pages.set(name, project);
      return ok(project);
    });
    this.#on("PATCH", `${acct}/pages/projects/:id`, async ({ params, body }) => {
      const project = s.pages.get(params[1] ?? "");
      if (!project) return fail(404, 8_000_007, "project not found");
      Object.assign(project, await body());
      return ok(project);
    });
    this.#on("DELETE", `${acct}/pages/projects/:id`, ({ params }) =>
      s.pages.delete(params[1] ?? "") ? ok(null) : fail(404, 8_000_007, "project not found"),
    );
    this.#on("GET", `${acct}/pages/projects/:id/domains`, ({ params, url }) => {
      const project = s.pages.get(params[1] ?? "");
      if (!project) return fail(404, 8_000_007, "project not found");
      const response = paginate(
        project.domains.map((d) => ({ ...d })),
        url,
        { def: 20, max: 25 },
      );
      // Simulates verification finishing once the pending status has been observed.
      for (const domain of project.domains)
        if (domain.status === "initializing") domain.status = "active";
      return response;
    });
    this.#on("POST", `${acct}/pages/projects/:id/domains`, async ({ params, body }) => {
      const project = s.pages.get(params[1] ?? "");
      if (!project) return fail(404, 8_000_007, "project not found");
      const domain = {
        id: this.id("n"),
        name: (await body()).name,
        status: "initializing",
        created_on: now(),
      };
      project.domains.push(domain);
      return ok(domain);
    });
    this.#on("DELETE", `${acct}/pages/projects/:id/domains/:id`, ({ params }) => {
      const project = s.pages.get(params[1] ?? "");
      if (!project) return fail(404, 8_000_007, "project not found");
      project.domains = project.domains.filter((d) => d.name !== params[2]);
      return ok(null);
    });
  }

  #crud(options: {
    path: string;
    items: Obj[];
    key: string;
    create: (input: Obj) => Obj;
    limits: PageLimits;
    notFound: [status: number, code: number, message: string];
    /** PUT update endpoint (default true). */
    update?: boolean;
  }): void {
    const { path, items, key, create, limits } = options;
    const notFound = () => fail(...options.notFound);
    this.#on("GET", path, ({ url }) => paginate(items, url, limits));
    this.#on("POST", path, async ({ body }) => {
      const item = create(await body());
      items.push(item);
      return ok(item);
    });
    if (options.update !== false) {
      this.#on("PUT", `${path}/:id`, async ({ params, body }) => {
        const item = items.find((i) => i[key] === params[1]);
        if (!item) return notFound();
        const input = await body();
        Object.assign(item, input, { [key]: params[1] });
        if ("policies" in input) item.policies = this.#expandPolicies(input.policies);
        return ok(item);
      });
    }
    this.#on("DELETE", `${path}/:id`, ({ params }) => {
      const index = items.findIndex((i) => i[key] === params[1]);
      if (index < 0) return notFound();
      items.splice(index, 1);
      return ok({ [key]: params[1] });
    });
  }

  /** Mirrors the upload validation of required binding fields. */
  #invalidBinding(bindings: unknown): string | undefined {
    if (bindings === undefined) return undefined;
    if (!Array.isArray(bindings)) return "bindings must be an array";
    // Each entry lists alternatives; d1 accepts `id` (documented) or `database_id` (schema, wrangler).
    const required: Record<string, string[]> = {
      kv_namespace: ["namespace_id"],
      r2_bucket: ["bucket_name"],
      d1: ["database_id|id"],
      queue: ["queue_name"],
      service: ["service"],
      analytics_engine: ["dataset"],
      plain_text: ["text"],
      secret_text: ["text"],
      json: ["json"],
    };
    for (const binding of bindings as Obj[]) {
      if (typeof binding.name !== "string" || typeof binding.type !== "string")
        return "binding name and type are required";
      for (const field of required[binding.type] ?? []) {
        if (field.split("|").every((f) => binding[f] === undefined))
          return `binding ${binding.name} of type ${binding.type} must have ${field}`;
      }
    }
    return undefined;
  }

  #expandPolicies(input: unknown): Obj[] {
    if (!Array.isArray(input)) return [];
    return input.map((p: Obj) => {
      const policy = this.state.accessPolicies.find((x) => x.id === p.id);
      return { ...policy, id: p.id, precedence: p.precedence };
    });
  }

  #withRuleIds(rules: unknown): Obj[] {
    if (!Array.isArray(rules)) return [];
    return rules.map((rule: Obj) => {
      const id = this.id("u");
      return {
        id,
        version: "1",
        ref: rule.ref ?? id,
        enabled: true,
        last_updated: new Date().toISOString(),
        ...rule,
      };
    });
  }

  #publicRuleset(ruleset: Obj): Obj {
    const { base: _base, ...rest } = ruleset;
    return rest;
  }

  #settingsFrom(metadata: Obj): FakeScript["settings"] {
    return {
      bindings: Array.isArray(metadata.bindings) ? (metadata.bindings as Obj[]) : [],
      compatibility_date: metadata.compatibility_date as string | undefined,
      compatibility_flags: (metadata.compatibility_flags as string[] | undefined) ?? [],
    };
  }

  #publicSettings(script: FakeScript): Obj {
    return {
      ...script.settings,
      // Secrets are write-only in the real API.
      bindings: script.settings.bindings.map((b) =>
        b.type === "secret_text" ? { type: b.type, name: b.name } : b,
      ),
    };
  }
}
