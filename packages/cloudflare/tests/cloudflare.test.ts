import {
  compareApplication,
  executeSync,
  parseApplication,
  parseManifestFile,
  planSync,
  type OwnershipRecord,
} from "@flare-cd/core";
import { describe, expect, test } from "vite-plus/test";
import {
  CloudflareApiError,
  CloudflareClient,
  TokenBucket,
  createCloudflareContext,
  createCloudflareRegistry,
  isNotFound,
  validateArtifactUrl,
  type SourceReader,
} from "../src/index.ts";
import { FakeCloudflare } from "../src/testing/index.ts";

const noSleep = () => Promise.resolve();

function client(fake: FakeCloudflare): CloudflareClient {
  return new CloudflareClient({
    apiToken: "t",
    fetch: fake.fetch,
    sleep: noSleep,
    rateLimiter: new TokenBucket({ capacity: 1e9, refillPerSecond: 1e9 }),
  });
}

describe("CloudflareClient", () => {
  test("paginates page-based list endpoints", async () => {
    const fake = new FakeCloudflare({ zones: ["example.com"] });
    const zone = fake.zone("example.com");
    for (let i = 0; i < 7; i++)
      fake.state.dnsRecords
        .get(zone.id)
        ?.push({ id: `r${i}`, type: "A", name: `h${i}.example.com`, content: "192.0.2.1" });
    const records = await client(fake).list(`/zones/${zone.id}/dns_records`, { perPage: 3 });
    expect(records).toHaveLength(7);
    expect(fake.requests.filter((r) => r.path.endsWith("dns_records"))).toHaveLength(3);
  });

  test("retries 5xx for idempotent requests but not POST", async () => {
    const fake = new FakeCloudflare({ zones: ["example.com"] });
    fake.failNext("GET", /^\/zones$/, 503, 2);
    await expect(client(fake).list("/zones", { perPage: 50 })).resolves.toHaveLength(1);
    fake.failNext("POST", /dns_records$/, 502);
    await expect(
      client(fake).request("POST", `/zones/${fake.zone("example.com").id}/dns_records`, {
        body: { type: "A", name: "x", content: "192.0.2.1" },
      }),
    ).rejects.toBeInstanceOf(CloudflareApiError);
  });

  test("rejects per_page above the documented maximum", async () => {
    const fake = new FakeCloudflare({ zones: ["example.com"] });
    await expect(client(fake).list("/zones", { perPage: 100 })).rejects.toBeInstanceOf(
      CloudflareApiError,
    );
  });

  test("follows result_info.cursor (R2) and result_info.cursors.after (Rulesets)", async () => {
    const fake = new FakeCloudflare({ zones: ["example.com"] });
    for (let i = 0; i < 5; i++)
      fake.state.r2.push({ name: `b${i}`, location: "ENAM", jurisdiction: "default" });
    const buckets = await client(fake).list<{ name: string }>(
      `/accounts/${fake.accountId}/r2/buckets`,
      {
        pagination: "cursor",
        perPage: 2,
        select: (result) => (result as { buckets: { name: string }[] }).buckets,
      },
    );
    expect(buckets.map((b) => b.name)).toEqual(["b0", "b1", "b2", "b3", "b4"]);
    expect(fake.requests.filter((r) => r.path.endsWith("/r2/buckets"))).toHaveLength(3);

    const zone = fake.zone("example.com");
    for (let i = 0; i < 3; i++)
      fake.state.rulesets.set(`r${i}`, {
        id: `r${i}`,
        base: `/zones/${zone.id}`,
        kind: "custom",
        phase: "http_request_firewall_custom",
        name: `rs${i}`,
      });
    const rulesets = await client(fake).list(`/zones/${zone.id}/rulesets`, {
      pagination: "cursor",
      perPage: 2,
    });
    expect(rulesets).toHaveLength(3);
  });

  test("stops page pagination at total_count when total_pages is absent (KV)", async () => {
    const fake = new FakeCloudflare();
    for (let i = 0; i < 4; i++) fake.state.kv.push({ id: `k${i}`, title: `t${i}` });
    const items = await client(fake).list(`/accounts/${fake.accountId}/storage/kv/namespaces`, {
      perPage: 2,
    });
    expect(items).toHaveLength(4);
    expect(fake.requests).toHaveLength(2);
  });

  test("isNotFound uses 404 and documented not-found codes only", () => {
    const error = (status: number, code: number) =>
      new CloudflareApiError({ status, errors: [{ code, message: "" }], method: "GET", path: "/" });
    expect(isNotFound(error(404, 1))).toBe(true);
    expect(isNotFound(error(400, 81044))).toBe(true);
    expect(isNotFound(error(400, 7404))).toBe(true);
    // 1001 is used for method_not_allowed, not for missing objects.
    expect(isNotFound(error(405, 1001))).toBe(false);
  });

  test("token bucket waits when empty", async () => {
    let now = 0;
    const waits: number[] = [];
    const bucket = new TokenBucket({
      capacity: 1,
      refillPerSecond: 2,
      now: () => now,
      sleep: (ms) => {
        waits.push(ms);
        now += ms;
        return Promise.resolve();
      },
    });
    await bucket.acquire();
    await bucket.acquire();
    expect(waits).toEqual([500]);
  });

  test("artifact URLs require https and an allow-listed public host", () => {
    expect(() => validateArtifactUrl("http://cdn.example.com/a.js", ["cdn.example.com"])).toThrow(
      /https/,
    );
    expect(() => validateArtifactUrl("https://127.0.0.1/a.js", ["127.0.0.1"])).toThrow(
      /not allowed/,
    );
    expect(() => validateArtifactUrl("https://evil.test/a.js", ["*.example.com"])).toThrow(
      /allowlist/,
    );
    expect(validateArtifactUrl("https://a.cdn.example.com/a.js", ["*.example.com"]).hostname).toBe(
      "a.cdn.example.com",
    );
  });
});

const manifestsYaml = `
apiVersion: cloudflare/v1
kind: ZoneSettings
metadata: {name: example-com}
spec:
  zone: example.com
  settings: {ssl: strict, always_use_https: "on", min_tls_version: "1.2"}
---
apiVersion: cloudflare/v1
kind: DNSRecord
metadata: {name: www}
spec: {zone: example.com, type: CNAME, content: example.com, proxied: true}
---
apiVersion: cloudflare/v1
kind: DNSRecord
metadata: {name: spf}
spec: {zone: example.com, type: TXT, name: "@", content: "v=spf1 -all"}
---
apiVersion: cloudflare/v1
kind: Ruleset
metadata: {name: custom-waf}
spec:
  zone: example.com
  name: Custom WAF
  phase: http_request_firewall_custom
  rules:
    - {action: block, expression: "(ip.src in {192.0.2.0/24})", description: Block bad IP range}
---
apiVersion: cloudflare/v1
kind: KVNamespace
metadata: {name: cache}
spec: {title: example-cache}
---
apiVersion: cloudflare/v1
kind: R2Bucket
metadata: {name: assets}
spec: {locationHint: enam}
---
apiVersion: cloudflare/v1
kind: D1Database
metadata: {name: main-db}
spec: {}
---
apiVersion: cloudflare/v1
kind: AccessPolicy
metadata: {name: employees}
spec:
  decision: allow
  include: [{email_domain: {domain: example.com}}]
---
apiVersion: cloudflare/v1
kind: AccessApplication
metadata: {name: admin}
spec:
  domain: admin.example.com
  sessionDuration: 24h
  policies: [{policyRef: employees}]
---
apiVersion: cloudflare/v1
kind: PagesProject
metadata: {name: docs}
spec: {productionBranch: main, domains: [docs.example.com]}
---
apiVersion: cloudflare/v1
kind: Worker
metadata: {name: api}
spec:
  name: example-api
  scriptSource: {type: gitPath, path: ../workers/api/dist}
  compatibilityDate: "2026-12-01"
  bindings:
    - {type: kv_namespace, name: CACHE, namespaceRef: cache}
    - {type: d1, name: DB, databaseRef: main-db}
    - {type: r2_bucket, name: ASSETS, bucketRef: assets}
    - {type: plain_text, name: MODE, text: production}
    - {type: secret_text, name: API_KEY, valueFrom: {env: API_KEY}}
  routes:
    - pattern: "api.example.com/*"
`;

function memorySource(files: Record<string, string>): SourceReader {
  const encoder = new TextEncoder();
  return {
    readFile: (path) => {
      const content = files[path];
      return content === undefined
        ? Promise.reject(new Error(`no such file ${path}`))
        : Promise.resolve(encoder.encode(content));
    },
    listFiles: (dir) => Promise.resolve(Object.keys(files).filter((f) => f.startsWith(`${dir}/`))),
  };
}

describe("resource handlers against the fake API", () => {
  test("full lifecycle: create, converge, drift, self-heal, prune", async () => {
    const fake = new FakeCloudflare({ zones: ["example.com"] });
    const files: Record<string, string> = {
      "workers/api/dist/index.js": "export default { fetch() { return new Response('v1') } }",
    };
    const ctx = createCloudflareContext({
      accountId: fake.accountId,
      client: client(fake),
      source: memorySource(files),
      secrets: { resolve: (ref) => Promise.resolve(ref.env === "API_KEY" ? "s3cret" : undefined) },
    });
    const registry = createCloudflareRegistry();
    const app = parseApplication({
      apiVersion: "gitops.cloudflare/v1",
      kind: "Application",
      metadata: { name: "example-prod" },
      spec: {
        source: { repoURL: "file:///repo", path: "prod" },
        destination: { accountId: fake.accountId, zones: ["example.com"] },
      },
    });
    const records = new Map<string, OwnershipRecord>();
    const sink = {
      putRecord: (r: OwnershipRecord) =>
        Promise.resolve(void records.set(`${r.kind}/${r.name}`, r)),
      deleteRecord: (_a: string, k: string, n: string) =>
        Promise.resolve(void records.delete(`${k}/${n}`)),
    };
    const { manifests, errors } = parseManifestFile(manifestsYaml, "prod/resources.yaml");
    expect(errors).toEqual([]);
    const compare = (list = manifests) =>
      compareApplication({
        app,
        manifests: list,
        registry,
        ctx,
        records: [...records.values()],
        ownerOf: (kind, id) =>
          Promise.resolve(
            [...records.values()].find((r) => r.kind === kind && r.externalId === id),
          ),
      });
    const sync = async (prune = false) => {
      ctx.inventory.invalidate();
      const comparison = await compare();
      return executeSync({ comparison, plan: planSync(comparison, { prune }), ctx, sink });
    };

    let comparison = await compare();
    expect(comparison.conditions).toEqual([]);
    expect(comparison.syncStatus).toBe("OutOfSync");

    const result = await sync();
    expect(result.resources.filter((r) => r.status === "Failed")).toEqual([]);
    expect(result.phase).toBe("Succeeded");

    ctx.inventory.invalidate();
    comparison = await compare();
    const notSynced = comparison.resources
      .filter((r) => r.status.status !== "Synced")
      .map((r) => [r.ref.name, r.status.reason, r.changes]);
    expect(notSynced).toEqual([]);

    // Worker wiring resolved through references.
    const script = fake.state.scripts.get("example-api");
    const kvId = records.get("KVNamespace/cache")?.externalId;
    expect(script?.settings.bindings).toContainEqual({
      type: "kv_namespace",
      name: "CACHE",
      namespace_id: kvId,
    });
    expect(fake.state.routes.get(fake.zone("example.com").id)).toEqual([
      expect.objectContaining({ pattern: "api.example.com/*", script: "example-api" }),
    ]);
    expect(fake.state.zoneSettings.get(fake.zone("example.com").id)?.ssl).toBe("strict");

    // Drift made in the dashboard is detected...
    const www = fake.state.dnsRecords
      .get(fake.zone("example.com").id)
      ?.find((r) => r.name === "www.example.com");
    if (www) www.proxied = false;
    fake.state.zoneSettings.get(fake.zone("example.com").id)!.ssl = "flexible";
    const rerelease = fake.state.scripts.get("example-api");
    if (rerelease) rerelease.etag = "changed-by-someone";
    ctx.inventory.invalidate();
    comparison = await compare();
    const drifted = Object.fromEntries(
      comparison.resources
        .filter((r) => r.status.status !== "Synced")
        .map((r) => [r.ref.name, r.changes.map((c) => c.path)]),
    );
    expect(drifted).toEqual({ www: ["/proxied"], "example-com": ["/ssl"], api: ["/contentHash"] });

    // ...and healed.
    expect((await sync()).phase).toBe("Succeeded");
    ctx.inventory.invalidate();
    expect((await compare()).syncStatus).toBe("Synced");

    // New script content is re-uploaded.
    files["workers/api/dist/index.js"] = "export default { fetch() { return new Response('v2') } }";
    const { manifests: v2 } = parseManifestFile(manifestsYaml, "prod/resources.yaml");
    ctx.inventory.invalidate();
    comparison = await compare(v2);
    expect(
      comparison.resources.find((r) => r.ref.name === "api")?.changes.map((c) => c.path),
    ).toEqual(["/contentHash"]);

    // Pruning removes everything except zone settings, which are only released.
    const keep = manifests.filter((m) => m.kind === "DNSRecord" && m.metadata.name === "www");
    ctx.inventory.invalidate();
    comparison = await compare(keep);
    const pruneResult = await executeSync({
      comparison,
      plan: planSync(comparison, { prune: true }),
      ctx,
      sink,
    });
    expect(pruneResult.phase).toBe("Succeeded");
    expect(fake.state.scripts.size).toBe(0);
    expect(fake.state.kv).toHaveLength(0);
    expect(fake.state.r2).toHaveLength(0);
    expect(fake.state.accessApps).toHaveLength(0);
    expect(fake.state.routes.get(fake.zone("example.com").id)).toEqual([]);
    expect(fake.state.zoneSettings.get(fake.zone("example.com").id)?.ssl).toBe("strict");
    expect([...records.keys()]).toEqual(["DNSRecord/www"]);
  });

  test("adopts existing objects and refuses objects owned by another Application", async () => {
    const fake = new FakeCloudflare({ zones: ["example.com"] });
    const zone = fake.zone("example.com");
    fake.state.dnsRecords.get(zone.id)?.push({
      id: "pre",
      type: "CNAME",
      name: "www.example.com",
      content: "example.com",
      proxied: true,
      ttl: 1,
      tags: [],
      comment: null,
    });
    const ctx = createCloudflareContext({ accountId: fake.accountId, client: client(fake) });
    const app = parseApplication({
      apiVersion: "gitops.cloudflare/v1",
      kind: "Application",
      metadata: { name: "a" },
      spec: { source: { repoURL: "file:///repo" }, destination: { accountId: fake.accountId } },
    });
    const { manifests } = parseManifestFile(manifestsYaml, "prod/resources.yaml");
    const www = manifests.filter((m) => m.metadata.name === "www");
    const base = { app, manifests: www, registry: createCloudflareRegistry(), ctx, records: [] };

    const adopt = await compareApplication({ ...base, ownerOf: () => Promise.resolve(undefined) });
    expect(adopt.resources[0]?.status.reason).toBe("Unmanaged");
    expect(
      planSync(adopt, { prune: false })
        .apply.flat()
        .map((s) => s.action),
    ).toEqual(["adopt"]);

    const owner: OwnershipRecord = {
      app: "other",
      kind: "DNSRecord",
      name: "www",
      externalId: "pre",
      scopeId: zone.id,
      deletionPolicy: "Delete",
      attributes: {},
      updatedAt: "",
    };
    const conflict = await compareApplication({ ...base, ownerOf: () => Promise.resolve(owner) });
    expect(conflict.resources[0]?.status.reason).toBe("Conflict");
    expect(conflict.conditions.map((c) => c.type)).toContain("OwnershipConflict");
  });
});

/** Runs compare/sync of a manifest file against the fake API. */
function harness(fake: FakeCloudflare, yaml: string, files: Record<string, string> = {}) {
  const ctx = createCloudflareContext({
    accountId: fake.accountId,
    client: client(fake),
    source: memorySource(files),
  });
  const registry = createCloudflareRegistry();
  const app = parseApplication({
    apiVersion: "gitops.cloudflare/v1",
    kind: "Application",
    metadata: { name: "t" },
    spec: {
      source: { repoURL: "file:///repo", path: "prod" },
      destination: { accountId: fake.accountId },
    },
  });
  const records = new Map<string, OwnershipRecord>();
  const sink = {
    putRecord: (r: OwnershipRecord) => Promise.resolve(void records.set(`${r.kind}/${r.name}`, r)),
    deleteRecord: (_a: string, k: string, n: string) =>
      Promise.resolve(void records.delete(`${k}/${n}`)),
  };
  const { manifests, errors } = parseManifestFile(yaml, "prod/resources.yaml");
  expect(errors).toEqual([]);
  const compare = () => {
    ctx.inventory.invalidate();
    return compareApplication({
      app,
      manifests,
      registry,
      ctx,
      records: [...records.values()],
      ownerOf: () => Promise.resolve(undefined),
    });
  };
  const sync = async () => {
    const comparison = await compare();
    const result = await executeSync({
      comparison,
      plan: planSync(comparison, { prune: false }),
      ctx,
      sink,
    });
    expect(result.resources.filter((r) => r.status === "Failed")).toEqual([]);
    return result;
  };
  return { ctx, compare, sync, records };
}

describe("request and response shapes", () => {
  test("DNS updates use PATCH so unmanaged record settings survive", async () => {
    const fake = new FakeCloudflare({ zones: ["example.com"] });
    const zone = fake.zone("example.com");
    fake.state.dnsRecords.get(zone.id)?.push({
      id: "rec",
      type: "CNAME",
      name: "www.example.com",
      content: "example.com",
      proxied: false,
      ttl: 1,
      tags: [],
      comment: null,
      settings: { flatten_cname: true },
    });
    const h = harness(
      fake,
      `apiVersion: cloudflare/v1
kind: DNSRecord
metadata: {name: www}
spec: {zone: example.com, type: CNAME, content: example.com, proxied: true, comment: managed}
`,
    );
    await h.sync();
    const record = fake.state.dnsRecords.get(zone.id)?.[0];
    expect(record).toMatchObject({
      proxied: true,
      comment: "managed",
      settings: { flatten_cname: true },
    });
    expect(fake.requests.some((r) => r.method === "PUT")).toBe(false);
    expect((await h.compare()).syncStatus).toBe("Synced");
  });

  test("DNS ttl must be automatic or at least 30 seconds", () => {
    const parse = (ttl: number) =>
      parseManifestFile(
        `apiVersion: cloudflare/v1
kind: DNSRecord
metadata: {name: a}
spec: {zone: example.com, type: A, content: 192.0.2.1, ttl: ${ttl}}
`,
        "x.yaml",
      );
    const { manifests } = parse(10);
    const registry = createCloudflareRegistry();
    const handler = registry.get("DNSRecord");
    expect(handler?.schema.safeParse(manifests[0]?.spec).success).toBe(false);
    expect(handler?.schema.safeParse(parse(1).manifests[0]?.spec).success).toBe(true);
    expect(handler?.schema.safeParse(parse(300).manifests[0]?.spec).success).toBe(true);
  });

  test("zone settings are read per setting, not through the deprecated list endpoint", async () => {
    const fake = new FakeCloudflare({ zones: ["example.com"] });
    const zone = fake.zone("example.com");
    const h = harness(
      fake,
      `apiVersion: cloudflare/v1
kind: ZoneSettings
metadata: {name: s}
spec: {zone: example.com, settings: {ssl: strict, http3: "on"}}
`,
    );
    await h.sync();
    expect(fake.state.zoneSettings.get(zone.id)?.ssl).toBe("strict");
    expect(fake.requests.some((r) => r.path === `/zones/${zone.id}/settings`)).toBe(false);
    expect(
      fake.requests.filter((r) => r.method === "PATCH").map((r) => r.path.split("/").pop()),
    ).toEqual(["ssl"]);
    expect((await h.compare()).syncStatus).toBe("Synced");
  });

  test("Worker uploads use documented binding fields and part content types", async () => {
    const fake = new FakeCloudflare();
    const h = harness(
      fake,
      `apiVersion: cloudflare/v1
kind: Worker
metadata: {name: api}
spec:
  scriptSource: {type: gitPath, path: ../w}
  compatibilityDate: "2026-12-01"
  bindings:
    - {type: d1, name: DB, databaseId: db-1}
    - {type: r2_bucket, name: B, bucketName: b, jurisdiction: eu}
    - {type: service, name: S, service: auth}
`,
      {
        "w/index.js": "import q from './q.sql'; export default {}",
        "w/q.sql": "select 1",
        "w/package.json": "{}",
      },
    );
    await h.sync();
    const script = fake.state.scripts.get("api");
    expect(Object.keys(script?.modules ?? {}).sort()).toEqual(["index.js", "q.sql"]);
    expect(script?.settings.bindings).toEqual([
      { type: "d1", name: "DB", database_id: "db-1" },
      { type: "r2_bucket", name: "B", bucket_name: "b", jurisdiction: "eu" },
      { type: "service", name: "S", service: "auth" },
    ]);
    expect((await h.compare()).syncStatus).toBe("Synced");
  });

  test("R2 location hints are create-only", async () => {
    const fake = new FakeCloudflare();
    // Re-created bucket names keep their original location regardless of the hint.
    fake.state.r2.push({ name: "assets", location: "WEUR", jurisdiction: "default" });
    const h = harness(
      fake,
      `apiVersion: cloudflare/v1
kind: R2Bucket
metadata: {name: assets}
spec: {locationHint: apac}
`,
    );
    await h.sync();
    expect((await h.compare()).syncStatus).toBe("Synced");
  });

  test("Pages custom domains are paginated and failed statuses degrade health", async () => {
    const fake = new FakeCloudflare();
    const domains = Array.from({ length: 30 }, (_, i) => `d${i}.example.com`);
    const h = harness(
      fake,
      `apiVersion: cloudflare/v1
kind: PagesProject
metadata: {name: docs}
spec: {productionBranch: main, domains: [${domains.join(", ")}]}
`,
    );
    await h.sync();
    let comparison = await h.compare();
    expect(comparison.syncStatus).toBe("Synced");
    const project = fake.state.pages.get("docs");
    expect(project?.domains).toHaveLength(30);
    const first = project?.domains[0];
    if (first) first.status = "deactivated";
    comparison = await h.compare();
    expect(comparison.resources[0]?.status.health.status).toBe("Degraded");
  });
});
