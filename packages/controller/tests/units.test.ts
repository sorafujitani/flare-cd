import {
  parseApplication,
  type AppStatus,
  type ApplicationInput,
  type Comparison,
  type ResourceComparison,
} from "@flare-cd/core";
import { describe, expect, test } from "vite-plus/test";
import { Metrics, WorkQueue, decideAutoSync, type AutoSyncPolicyOptions } from "../src/index.ts";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("WorkQueue", () => {
  test("deduplicates pending keys and re-runs a key enqueued while running", async () => {
    const runs: string[] = [];
    const gate = deferred();
    const queue = new WorkQueue({
      concurrency: 1,
      worker: async (key) => {
        runs.push(key);
        if (runs.length === 1) await gate.promise;
      },
      onError: () => {},
    });
    queue.add("a"); // running
    queue.add("b"); // pending
    queue.add("b"); // deduplicated
    queue.add("a"); // dirty: re-run after the current run
    queue.add("a"); // still a single re-run
    expect(queue.size).toBe(2);
    gate.resolve();
    await queue.idle();
    expect(runs).toEqual(["a", "b", "a"]);
  });

  test("respects the concurrency limit and never runs a key twice at once", async () => {
    let active = 0;
    let peak = 0;
    const activeKeys = new Set<string>();
    const queue = new WorkQueue({
      concurrency: 2,
      worker: async (key) => {
        expect(activeKeys.has(key)).toBe(false);
        activeKeys.add(key);
        peak = Math.max(peak, ++active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
        activeKeys.delete(key);
      },
      onError: () => {},
    });
    for (const key of ["a", "b", "c", "d", "a", "b"]) queue.add(key);
    await queue.idle();
    expect(peak).toBe(2);
  });

  test("reports worker errors and keeps processing, even if onError throws", async () => {
    const errors: string[] = [];
    const runs: string[] = [];
    const queue = new WorkQueue({
      concurrency: 1,
      worker: (key) => {
        runs.push(key);
        return key === "bad" ? Promise.reject(new Error("boom")) : Promise.resolve();
      },
      onError: (key, error) => {
        errors.push(`${key}: ${(error as Error).message}`);
        throw new Error("handler failed");
      },
    });
    queue.add("bad");
    queue.add("good");
    await queue.idle();
    expect(errors).toEqual(["bad: boom"]);
    expect(runs).toEqual(["bad", "good"]);
    expect(queue.size).toBe(0);
  });

  test("stop drops pending work, lets running work finish and ignores new keys", async () => {
    const runs: string[] = [];
    const gate = deferred();
    const queue = new WorkQueue({
      concurrency: 1,
      worker: async (key) => {
        runs.push(key);
        await gate.promise;
      },
      onError: () => {},
    });
    queue.add("a");
    queue.add("b");
    queue.add("a");
    queue.stop();
    queue.add("c");
    const idle = queue.idle();
    gate.resolve();
    await idle;
    expect(runs).toEqual(["a"]);
  });
});

describe("Metrics", () => {
  const status = (sync: AppStatus["sync"]["status"], outOfSync: number): AppStatus => ({
    sync: { status: sync },
    health: { status: "Healthy" },
    conditions: [],
    resources: [],
    counts: { total: 2, synced: 2 - outOfSync, outOfSync, requiresPruning: 0, errors: 0 },
  });

  test("renders counters, gauges and escaped labels", () => {
    const metrics = new Metrics();
    metrics.reconciled('we"ird\\app\n', "ok", 1500);
    metrics.reconciled('we"ird\\app\n', "ok", 500);
    metrics.synced("a", "Failed", true);
    metrics.setAppStatus("a", status("OutOfSync", 1));
    const text = metrics.render({ cloudflareRequests: 7, queueDepth: 3 });
    expect(text).toContain('flarecd_reconcile_total{app="we\\"ird\\\\app\\n",result="ok"} 2');
    expect(text).toContain("flarecd_reconcile_duration_seconds_sum 2.000");
    expect(text).toContain("flarecd_reconcile_duration_seconds_count 2");
    expect(text).toContain('flarecd_sync_total{app="a",phase="Failed",automated="true"} 1');
    expect(text).toContain('flarecd_app_out_of_sync_resources{app="a"} 1');
    expect(text).toContain("flarecd_cloudflare_requests_total 7");
    expect(text).toContain("flarecd_queue_depth 3");
    expect(text.endsWith("\n")).toBe(true);
  });

  test("forget removes the series of a deleted Application", () => {
    const metrics = new Metrics();
    metrics.setAppStatus("gone", status("Synced", 0));
    metrics.forget("gone");
    expect(metrics.render({ cloudflareRequests: 0, queueDepth: 0 })).not.toContain('app="gone"');
  });
});

describe("decideAutoSync boundaries", () => {
  type Automated = NonNullable<NonNullable<ApplicationInput["spec"]["syncPolicy"]>["automated"]>;
  const app = (automated: Automated) =>
    parseApplication({
      apiVersion: "gitops.cloudflare/v1",
      kind: "Application",
      metadata: { name: "a" },
      spec: {
        source: { repoURL: "memory://r" },
        destination: { accountId: "x" },
        syncPolicy: {
          automated,
          retry: { limit: 2, backoff: { duration: "10s", factor: 2, maxDuration: "1m" } },
        },
      },
    });

  const resource = (
    status: ResourceComparison<unknown>["status"],
    stale = false,
  ): ResourceComparison<unknown> =>
    // SAFETY: decideAutoSync only reads `status` and `stale`.
    ({ status, stale }) as ResourceComparison<unknown>;

  const comparison = (
    resources: ResourceComparison<unknown>[],
    extra: Partial<Comparison<unknown>> = {},
  ): Comparison<unknown> =>
    // SAFETY: decideAutoSync only reads the fields set here.
    ({
      syncStatus: "OutOfSync",
      revision: "rev1",
      conditions: [],
      desiredCount: resources.length,
      resources,
      ...extra,
    }) as Comparison<unknown>;

  const modified = resource({
    kind: "DNSRecord",
    name: "www",
    apiVersion: "cloudflare/v1",
    status: "OutOfSync",
    reason: "Modified",
    health: { status: "Healthy" },
  });
  const prunable = resource({
    kind: "DNSRecord",
    name: "old",
    apiVersion: "cloudflare/v1",
    status: "OutOfSync",
    reason: "RequiresPruning",
    requiresPruning: true,
    health: { status: "Healthy" },
  });
  const t0 = Date.parse("2026-12-01T00:00:00Z");
  const at = (ms: number): AutoSyncPolicyOptions => ({
    now: new Date(t0 + ms),
    selfHealBackoffMs: 5_000,
  });
  const synced: AppStatus = {
    sync: { status: "Synced", revision: "rev1" },
    health: { status: "Healthy" },
    conditions: [],
    resources: [],
    counts: { total: 1, synced: 1, outOfSync: 0, requiresPruning: 0, errors: 0 },
    lastSyncedRevision: "rev1",
    lastAutoSyncAttemptAt: new Date(t0).toISOString(),
    lastAutoSyncRevision: "rev1",
  };

  test("a new revision syncs; drift on the synced revision needs selfHeal", () => {
    const manual = app({ prune: false, selfHeal: false });
    expect(decideAutoSync(manual, undefined, comparison([modified]), at(0))).toEqual({
      sync: true,
      prune: false,
      reason: "NewRevision",
    });
    expect(decideAutoSync(manual, synced, comparison([modified]), at(60_000))).toMatchObject({
      sync: false,
      message: expect.stringContaining("selfHeal is disabled"),
    });
  });

  test("self-heal waits exactly selfHealBackoffMs after the last attempt", () => {
    const heal = app({ selfHeal: true });
    expect(decideAutoSync(heal, synced, comparison([modified]), at(4_999))).toMatchObject({
      sync: false,
      message: "waiting for self-heal backoff",
    });
    expect(decideAutoSync(heal, synced, comparison([modified]), at(5_000))).toMatchObject({
      sync: true,
      reason: "SelfHeal",
    });
  });

  test("pruning-only changes need automated prune", () => {
    expect(
      decideAutoSync(app({ prune: false }), undefined, comparison([prunable]), at(0)),
    ).toMatchObject({ sync: false, message: expect.stringContaining("prune is disabled") });
    expect(decideAutoSync(app({ prune: true }), undefined, comparison([prunable]), at(0))).toEqual({
      sync: true,
      prune: true,
      reason: "NewRevision",
    });
  });

  test("stale, conflicting and errored resources are not actionable", () => {
    const conflict = resource({ ...modified.status, reason: "Conflict" });
    const errored = resource({ ...modified.status, reason: "Error" });
    const stale = resource(modified.status, true);
    expect(
      decideAutoSync(app({}), undefined, comparison([conflict, errored, stale]), at(0)).sync,
    ).toBe(false);
  });

  test("comparison errors and empty renders block automated sync", () => {
    const failed = comparison([modified], {
      conditions: [{ type: "ComparisonError", message: "x", lastTransitionTime: "" }],
    });
    expect(decideAutoSync(app({}), undefined, failed, at(0))).toMatchObject({ sync: false });
    const empty = comparison([prunable], { desiredCount: 0 });
    expect(decideAutoSync(app({ prune: true }), undefined, empty, at(0))).toMatchObject({
      sync: false,
      message: expect.stringContaining("allowEmpty"),
    });
    expect(
      decideAutoSync(app({ prune: true, allowEmpty: true }), undefined, empty, at(0)),
    ).toMatchObject({ sync: true });
  });

  test("retries back off per attempt and stop after the limit", () => {
    const failing = (failures: number): AppStatus => ({
      ...synced,
      lastSyncedRevision: "rev0",
      autoSyncFailures: failures,
    });
    const auto = app({});
    // Attempt 1 failed: wait 10s.
    expect(decideAutoSync(auto, failing(1), comparison([modified]), at(9_999))).toMatchObject({
      sync: false,
      message: "waiting for retry backoff",
    });
    expect(decideAutoSync(auto, failing(1), comparison([modified]), at(10_000))).toMatchObject({
      sync: true,
      reason: "Retry",
    });
    // Attempt 2 failed: wait 20s.
    expect(decideAutoSync(auto, failing(2), comparison([modified]), at(19_999)).sync).toBe(false);
    expect(decideAutoSync(auto, failing(2), comparison([modified]), at(20_000)).sync).toBe(true);
    // limit = 2 retries after the first failure.
    expect(decideAutoSync(auto, failing(3), comparison([modified]), at(600_000))).toMatchObject({
      sync: false,
      message: expect.stringContaining("waiting for a new revision"),
    });
    // A new revision resets the failure count.
    expect(
      decideAutoSync(auto, failing(3), comparison([modified], { revision: "rev2" }), at(0)),
    ).toMatchObject({ sync: true, reason: "NewRevision" });
  });
});
