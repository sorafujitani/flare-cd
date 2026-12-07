import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseApplication, type OwnershipRecord } from "@flare-cd/core";
import { afterAll, describe, expect, test } from "vite-plus/test";
import { MemoryStore, SqlStore, type SqlDriver, type StateStore } from "../src/index.ts";
import { nodeSqliteDriver, openSqliteStore } from "../src/node/index.ts";

const tmp = mkdtempSync(join(tmpdir(), "flare-cd-store-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const app = parseApplication({
  apiVersion: "gitops.cloudflare/v1",
  kind: "Application",
  metadata: { name: "example" },
  spec: { source: { repoURL: "https://github.com/o/r" }, destination: { accountId: "a" } },
});

const record = (name: string, externalId: string): OwnershipRecord => ({
  app: "example",
  kind: "DNSRecord",
  name,
  externalId,
  scopeId: "z",
  deletionPolicy: "Delete",
  attributes: { etag: "e" },
  updatedAt: "2026-01-01T00:00:00.000Z",
});

async function exercise(store: StateStore) {
  await store.putApplication(app);
  await store.putApplication(app);
  expect((await store.listApplications()).map((a) => a.metadata.name)).toEqual(["example"]);
  expect((await store.getApplication("example"))?.spec.source.repoURL).toBe(
    "https://github.com/o/r",
  );

  await store.putOwned(record("www", "id1"));
  await store.putOwned(record("api", "id2"));
  await store.putOwned({ ...record("api", "id3") });
  expect((await store.listOwned("example")).map((r) => r.externalId).sort()).toEqual([
    "id1",
    "id3",
  ]);
  expect((await store.findOwner("DNSRecord", "id3"))?.name).toBe("api");
  await store.deleteOwned("example", "DNSRecord", "www");
  expect(await store.findOwner("DNSRecord", "id1")).toBeUndefined();

  for (let i = 0; i < 5; i++) {
    await store.appendHistory({
      id: `h${i}`,
      app: "example",
      phase: "Succeeded",
      startedAt: `2026-01-0${i + 1}T00:00:00.000Z`,
      initiatedBy: { automated: true },
      dryRun: false,
      prune: false,
      resources: [],
    });
    await store.appendEvent({
      id: `e${i}`,
      app: "example",
      at: "",
      type: "Normal",
      reason: "R",
      message: `m${i}`,
    });
  }
  expect((await store.listHistory("example")).map((h) => h.id)).toEqual(["h4", "h3", "h2"]);
  expect((await store.listEvents("example", 2)).map((e) => e.message)).toEqual(["m4", "m3"]);

  await store.deleteApplication("example");
  expect(await store.getApplication("example")).toBeUndefined();
  expect(await store.listOwned("example")).toEqual([]);
}

describe("stores", () => {
  test("memory store", async () => {
    await exercise(new MemoryStore({ historyPerApp: 3, eventsPerApp: 3 }));
  });
  test("sqlite store", async () => {
    const store = await openSqliteStore(":memory:", { historyPerApp: 3, eventsPerApp: 3 });
    await store.migrate();
    await exercise(store);
    await store.close();
  });
});

describe("SqlStore migrations", () => {
  test("re-running migrations on an existing database keeps the data", async () => {
    const path = join(tmp, "nested", "flare-cd.db");
    const first = await openSqliteStore(path);
    await first.putApplication(app);
    await first.putOwned(record("www", "id1"));
    await first.close();

    const second = await openSqliteStore(path);
    await second.migrate();
    expect((await second.getApplication("example"))?.metadata.name).toBe("example");
    expect((await second.findOwner("DNSRecord", "id1"))?.name).toBe("www");
    await second.close();
  });

  test("only pending migrations run", async () => {
    const executed: string[] = [];
    const inner = nodeSqliteDriver(":memory:");
    const driver: SqlDriver = {
      exec: (sql, params) => {
        executed.push(sql);
        return inner.exec(sql, params);
      },
      query: (sql, params) => inner.query(sql, params),
    };
    const store = new SqlStore(driver);
    await store.migrate();
    const firstRun = executed.length;
    executed.length = 0;
    await store.migrate();
    // Only the bookkeeping table check runs again.
    expect(executed).toHaveLength(1);
    expect(firstRun).toBeGreaterThan(1);
    inner.close();
  });

  test("corrupted JSON is reported instead of returned", async () => {
    const driver = nodeSqliteDriver(":memory:");
    const store = new SqlStore(driver);
    await store.migrate();
    await driver.exec("INSERT INTO app_status (name, status) VALUES (?, ?)", ["x", "{broken"]);
    await expect(store.getStatus("x")).rejects.toThrow(/corrupted JSON/);
    driver.close();
  });
});

describe("retention", () => {
  test("history entries with the same id are replaced, not duplicated", async () => {
    const stores: StateStore[] = [new MemoryStore(), await openSqliteStore(":memory:")];
    for (const store of stores) {
      const entry = {
        id: "op",
        app: "example",
        phase: "Running" as const,
        startedAt: "2026-01-01T00:00:00.000Z",
        initiatedBy: { automated: true },
        dryRun: false,
        prune: false,
        resources: [],
      };
      await store.appendHistory(entry);
      await store.appendHistory({ ...entry, phase: "Succeeded" });
      expect((await store.listHistory("example")).map((h) => h.phase)).toEqual(["Succeeded"]);
      await store.close?.();
    }
  });
});
