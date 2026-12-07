import { FakeCloudflare } from "@flare-cd/cloudflare/testing";
import { parseApplication, type ApplicationInput } from "@flare-cd/core";
import { MemorySourceProvider, SourceController } from "@flare-cd/source";
import { MemoryStore } from "@flare-cd/store";
import { describe, expect, test } from "vite-plus/test";
import {
  ApplicationController,
  decideAutoSync,
  envCredentials,
  envSecrets,
  retryDelayMs,
} from "../src/index.ts";

const REPO = "memory://github.com/acme/cf-config";

const dns = (name: string, content = "192.0.2.1", extra = "") =>
  `apiVersion: cloudflare/v1\nkind: DNSRecord\nmetadata: {name: ${name}${extra}}\nspec: {zone: example.com, type: A, content: "${content}", proxied: true}\n`;

const worker = `apiVersion: cloudflare/v1
kind: KVNamespace
metadata: {name: cache}
spec: {}
---
apiVersion: cloudflare/v1
kind: Worker
metadata: {name: api}
spec:
  scriptSource: {type: gitPath, path: ../../../workers/api/dist}
  compatibilityDate: "2026-12-01"
  bindings: [{type: kv_namespace, name: CACHE, namespaceRef: cache}]
  routes: [{pattern: "api.example.com/*"}]
`;

function setup(
  options: {
    automated?: { prune?: boolean; selfHeal?: boolean; allowEmpty?: boolean } | null;
  } = {},
) {
  let now = Date.parse("2026-12-01T00:00:00Z");
  const clock = () => new Date(now);
  const fake = new FakeCloudflare({ zones: ["example.com"] });
  const git = new MemorySourceProvider();
  const store = new MemoryStore();
  const controller = new ApplicationController({
    store,
    sources: new SourceController({ providers: [git], resolveTtlMs: 0 }),
    credentials: envCredentials({ CLOUDFLARE_API_TOKEN: "test-token" }),
    secrets: envSecrets({}),
    cloudflare: { fetch: fake.fetch, inventoryTtlMs: 0 },
    clock,
    selfHealBackoffMs: 5_000,
  });
  const automated =
    options.automated === null ? undefined : (options.automated ?? { prune: true, selfHeal: true });
  const app: ApplicationInput = {
    apiVersion: "gitops.cloudflare/v1",
    kind: "Application",
    metadata: { name: "example-prod" },
    spec: {
      source: { repoURL: REPO, path: "configs/prod/example.com", targetRevision: "main" },
      destination: { accountId: fake.accountId },
      syncPolicy: {
        ...(automated ? { automated } : {}),
        retry: { limit: 2, backoff: { duration: "10s", factor: 2, maxDuration: "1m" } },
      },
    },
  };
  const advance = (ms: number) => {
    now += ms;
  };
  const commit = (files: Record<string, string>) =>
    git.commit(REPO, {
      "workers/api/dist/index.js": "export default {fetch(){return new Response('ok')}}",
      ...files,
    });
  return { fake, git, store, controller, app, advance, commit };
}

const zoneRecords = (fake: FakeCloudflare) =>
  fake.state.dnsRecords.get(fake.zone("example.com").id) ?? [];

describe("ApplicationController", () => {
  test("automated sync, self-heal and prune", async () => {
    const { fake, controller, app, advance, commit, store } = setup();
    await commit({
      "configs/prod/example.com/dns.yaml": dns("www") + "---\n" + dns("api"),
      "configs/prod/example.com/worker.yaml": worker,
    });
    await controller.createApplication(app);
    await controller.idle();

    let view = await controller.getApplication("example-prod");
    expect(view.status?.sync.status).toBe("Synced");
    expect(view.status?.health.status).toBe("Healthy");
    expect(view.status?.operationState?.initiatedBy).toEqual({ automated: true });
    expect(
      zoneRecords(fake)
        .map((r) => String(r.name))
        .toSorted((a, b) => a.localeCompare(b)),
    ).toEqual(["api.example.com", "www.example.com"]);
    expect(fake.state.scripts.has("api")).toBe(true);

    // Someone edits the record in the dashboard: detected and healed.
    const www = zoneRecords(fake).find((r) => r.name === "www.example.com");
    if (www) www.content = "198.51.100.7";
    advance(10_000);
    await controller.refresh("example-prod");
    expect(zoneRecords(fake).find((r) => r.name === "www.example.com")?.content).toBe("192.0.2.1");
    const events = (await controller.events("example-prod")).map((e) => e.reason);
    expect(events).toContain("DriftDetected");
    expect(events).toContain("AutoSyncSelfHeal");

    // Removing a manifest from Git prunes the record.
    await commit({
      "configs/prod/example.com/dns.yaml": dns("www"),
      "configs/prod/example.com/worker.yaml": worker,
    });
    advance(10_000);
    await controller.refresh("example-prod");
    expect(zoneRecords(fake).map((r) => r.name)).toEqual(["www.example.com"]);
    view = await controller.getApplication("example-prod");
    expect(view.status?.sync.status).toBe("Synced");
    expect((await controller.history("example-prod")).length).toBe(3);

    // Cascade delete removes everything the Application owns.
    await controller.deleteApplication("example-prod", {
      cascade: true,
      initiator: { username: "alice" },
    });
    expect(zoneRecords(fake)).toEqual([]);
    expect(fake.state.scripts.size).toBe(0);
    expect(fake.state.kv).toEqual([]);
    expect(await store.listApplications()).toEqual([]);
  });

  test("manual sync policy leaves drift as OutOfSync until synced", async () => {
    const { fake, controller, app, commit } = setup({ automated: null });
    await commit({ "configs/prod/example.com/dns.yaml": dns("www") });
    await controller.createApplication(app);
    await controller.idle();
    let view = await controller.getApplication("example-prod");
    expect(view.status?.sync.status).toBe("OutOfSync");
    expect(zoneRecords(fake)).toEqual([]);

    const diff = await controller.diff("example-prod");
    expect(diff.resources[0]?.reason).toBe("Missing");
    expect(diff.resources[0]?.unified).toContain("+ content: 192.0.2.1");

    const dry = await controller.sync("example-prod", { dryRun: true }, { username: "alice" });
    expect(dry.resources).toEqual([
      expect.objectContaining({
        kind: "DNSRecord",
        name: "www",
        action: "create",
        status: "Planned",
      }),
    ]);
    expect(zoneRecords(fake)).toEqual([]);

    const op = await controller.sync("example-prod", {}, { username: "alice" });
    expect(op.phase).toBe("Succeeded");
    view = await controller.getApplication("example-prod");
    expect(view.status?.sync.status).toBe("Synced");
    expect(view.status?.lastSyncedRevision).toBe(op.revision);
    expect((await controller.history("example-prod"))[0]?.initiatedBy).toEqual({
      username: "alice",
    });
  });

  test("Orphan deletion policy keeps objects and pruning requires prune=true", async () => {
    const { fake, controller, app, commit, advance } = setup({
      automated: { prune: false, selfHeal: true },
    });
    await commit({
      "configs/prod/example.com/dns.yaml":
        dns("www") + "---\n" + dns("keep", "192.0.2.9", ", deletionPolicy: Orphan"),
    });
    await controller.createApplication(app);
    await controller.idle();
    await commit({ "configs/prod/example.com/dns.yaml": dns("www") });
    advance(10_000);
    await controller.refresh("example-prod");
    let view = await controller.getApplication("example-prod");
    expect(view.status?.sync.status).toBe("OutOfSync");
    expect(view.status?.resources.find((r) => r.name === "keep")?.willOrphan).toBe(true);
    expect(view.status?.autoSyncMessage).toContain("prune is disabled");

    await controller.sync("example-prod", { prune: true }, { username: "bob" });
    view = await controller.getApplication("example-prod");
    expect(view.status?.sync.status).toBe("Synced");
    expect(
      zoneRecords(fake)
        .map((r) => String(r.name))
        .toSorted((a, b) => a.localeCompare(b)),
    ).toEqual(["keep.example.com", "www.example.com"]);
  });

  test("empty renders never prune without allowEmpty", async () => {
    const { fake, controller, app, commit, advance } = setup();
    await commit({ "configs/prod/example.com/dns.yaml": dns("www") });
    await controller.createApplication(app);
    await controller.idle();
    await commit({ "configs/prod/example.com/dns.yaml": "# everything removed\n" });
    advance(10_000);
    await controller.refresh("example-prod");
    expect(zoneRecords(fake)).toHaveLength(1);
    expect((await controller.getApplication("example-prod")).status?.autoSyncMessage).toContain(
      "allowEmpty",
    );
  });

  test("failed automated syncs back off and stop after the retry limit", async () => {
    const { fake, controller, app, commit, advance } = setup();
    await commit({ "configs/prod/example.com/dns.yaml": dns("www") });
    fake.failNext("POST", /dns_records$/, 400, 100);
    await controller.createApplication(app);
    await controller.idle();
    let status = (await controller.getApplication("example-prod")).status;
    expect(status?.operationState?.phase).toBe("Failed");
    expect(status?.autoSyncFailures).toBe(1);
    expect(status?.conditions.map((c) => c.type)).toContain("SyncError");

    advance(5_000);
    await controller.refresh("example-prod");
    expect((await controller.getApplication("example-prod")).status?.autoSyncMessage).toBe(
      "waiting for retry backoff",
    );
    advance(10_000);
    await controller.refresh("example-prod");
    advance(30_000);
    await controller.refresh("example-prod");
    status = (await controller.getApplication("example-prod")).status;
    expect(status?.autoSyncFailures).toBe(3);
    advance(120_000);
    await controller.refresh("example-prod");
    expect((await controller.getApplication("example-prod")).status?.autoSyncMessage).toContain(
      "waiting for a new revision",
    );
  });

  test("push notifications invalidate the source and queue matching Applications", async () => {
    const { fake, controller, app, commit } = setup();
    await commit({ "configs/prod/example.com/dns.yaml": dns("www") });
    await controller.createApplication(app);
    await controller.idle();
    await commit({ "configs/prod/example.com/dns.yaml": dns("www", "203.0.113.5") });
    expect(
      await controller.notifyPush({
        repoURL: "memory://github.com/acme/cf-config.git",
        ref: "refs/heads/feature",
      }),
    ).toEqual([]);
    expect(await controller.notifyPush({ repoURL: REPO, ref: "refs/heads/main" })).toEqual([
      "example-prod",
    ]);
    await controller.idle();
    expect(zoneRecords(fake)[0]?.content).toBe("203.0.113.5");
    expect(controller.renderMetrics()).toContain(
      'flarecd_app_info{app="example-prod",sync_status="Synced",health_status="Healthy"} 1',
    );
  });

  test("ownership conflicts between Applications are reported, not overwritten", async () => {
    const { controller, app, commit } = setup();
    await commit({ "configs/prod/example.com/dns.yaml": dns("www") });
    await controller.createApplication(app);
    await controller.idle();
    await controller.createApplication({ ...app, metadata: { name: "intruder" } });
    await controller.idle();
    const intruder = await controller.getApplication("intruder");
    expect(intruder.status?.resources[0]?.reason).toBe("Conflict");
    expect(intruder.status?.conditions.map((c) => c.type)).toContain("OwnershipConflict");
  });
});

describe("decideAutoSync", () => {
  test("retry delay grows exponentially", () => {
    const app = parseApplication({
      apiVersion: "gitops.cloudflare/v1",
      kind: "Application",
      metadata: { name: "a" },
      spec: {
        source: { repoURL: REPO },
        destination: { accountId: "x" },
        syncPolicy: { retry: { backoff: { duration: "5s", factor: 2, maxDuration: "30s" } } },
      },
    });
    expect([1, 2, 3, 4, 5].map((n) => retryDelayMs(app, n))).toEqual([
      5_000, 10_000, 20_000, 30_000, 30_000,
    ]);
    expect(
      decideAutoSync(app, undefined, { syncStatus: "OutOfSync" } as never, {
        now: new Date(),
        selfHealBackoffMs: 0,
      }),
    ).toEqual({ sync: false });
  });
});
