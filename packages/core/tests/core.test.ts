import { describe, expect, test } from "vite-plus/test";
import * as z from "zod";
import {
  HandlerRegistry,
  compareApplication,
  defineHandler,
  diffJson,
  executeSync,
  normalizeRepoURL,
  parseApplication,
  parseDuration,
  parseManifestFile,
  planSync,
  projectOnto,
  removePointers,
  unifiedDiff,
  type LiveObject,
  type OwnershipRecord,
} from "../src/index.ts";

describe("diffJson", () => {
  test("reports field-level changes independent of key order", () => {
    expect(diffJson({ a: 1, b: { c: 2 } }, { b: { c: 2 }, a: 1 })).toEqual([]);
    expect(diffJson({ a: 1, list: [1, 2] }, { a: 2, list: [1], extra: true })).toEqual([
      { path: "/a", op: "replace", from: 2, to: 1 },
      { path: "/extra", op: "remove", from: true },
      { path: "/list/1", op: "add", to: 2 },
    ]);
  });

  test("removePointers supports wildcards", () => {
    expect(
      removePointers(
        {
          rules: [
            { id: 1, x: 1 },
            { id: 2, x: 2 },
          ],
        },
        ["/rules/*/id"],
      ),
    ).toEqual({
      rules: [{ x: 1 }, { x: 2 }],
    });
  });

  test("projectOnto keeps only declared keys", () => {
    expect(projectOnto({ a: 1, b: { c: 1, d: 2 }, e: 3 }, { a: 0, b: { c: 0 } })).toEqual({
      a: 1,
      b: { c: 1 },
    });
  });
});

describe("manifests and applications", () => {
  test("parses multi-document YAML and reports invalid documents", () => {
    const { manifests, errors } = parseManifestFile(
      `apiVersion: cloudflare/v1\nkind: DNSRecord\nmetadata: {name: www}\nspec: {zone: example.com}\n---\n---\nkind: Broken\n`,
      "dns.yaml",
    );
    expect(manifests).toHaveLength(1);
    expect(manifests[0]?.origin).toEqual({ file: "dns.yaml", index: 0 });
    expect(errors).toHaveLength(1);
  });

  test("applies Application defaults", () => {
    const app = parseApplication({
      apiVersion: "gitops.cloudflare/v1",
      kind: "Application",
      metadata: { name: "example" },
      spec: { source: { repoURL: "https://github.com/o/r" }, destination: { accountId: "a" } },
    });
    expect(app.spec.source.targetRevision).toBe("HEAD");
    expect(app.spec.syncPolicy.syncOptions).toEqual([]);
    expect(() =>
      parseApplication({
        ...app,
        spec: { ...app.spec, syncPolicy: { syncOptions: ["Bogus=true"] } },
      }),
    ).toThrow();
  });

  test("normalizes repository URLs", () => {
    expect(normalizeRepoURL("git@github.com:Org/Repo.git")).toBe("https://github.com/Org/Repo");
    expect(normalizeRepoURL("https://GitHub.com/Org/Repo/")).toBe("https://github.com/Org/Repo");
  });

  test("parses durations", () => {
    expect(parseDuration("1h30m")).toBe(5_400_000);
    expect(parseDuration("45")).toBe(45_000);
    expect(() => parseDuration("soon")).toThrow();
  });

  test("renders unified diffs", () => {
    expect(unifiedDiff({ a: 1 }, { a: 2 })).toContain("- a: 1\n+ a: 2");
    expect(unifiedDiff({ a: 1 }, { a: 1 })).toBe("");
  });
});

// A toy in-memory resource to exercise the generic engine.
interface Ctx {
  objects: Map<string, { id: string; value: string; parent?: string }>;
  seq: number;
}
const thing = defineHandler<
  { value: string; parentRef?: string },
  { id: string; value: string; parent?: string },
  Ctx
>({
  kind: "Thing",
  apiVersion: "test/v1",
  description: "test",
  schema: z.object({ value: z.string(), parentRef: z.string().optional() }),
  order: 1,
  deletable: true,
  dependencies: (spec) => (spec.parentRef ? [{ kind: "Thing", name: spec.parentRef }] : []),
  get: (record, ctx) => {
    const raw = ctx.objects.get(record.externalId);
    return Promise.resolve(raw ? { externalId: raw.id, scopeId: "s", raw } : null);
  },
  find: () => Promise.resolve(null),
  desired: (input) => ({
    value: input.spec.value,
    parent: input.spec.parentRef ? input.refs.placeholder("Thing", input.spec.parentRef) : null,
  }),
  observe: (live) => ({ value: live.raw.value, parent: live.raw.parent ?? null }),
  create: (input) => {
    const id = `id${++input.ctx.seq}`;
    const parent = input.spec.parentRef
      ? input.refs.require("Thing", input.spec.parentRef)
      : undefined;
    const raw = { id, value: input.spec.value, parent };
    input.ctx.objects.set(id, raw);
    return Promise.resolve({ live: { externalId: id, scopeId: "s", raw } satisfies LiveObject });
  },
  update: (live, input) => {
    live.raw.value = input.spec.value;
    return Promise.resolve({ live });
  },
  delete: (record, ctx) => {
    ctx.objects.delete(record.externalId);
    return Promise.resolve();
  },
});

describe("engine", () => {
  const app = parseApplication({
    apiVersion: "gitops.cloudflare/v1",
    kind: "Application",
    metadata: { name: "app" },
    spec: { source: { repoURL: "file:///x" }, destination: { accountId: "a" } },
  });
  const manifest = (name: string, spec: object) => ({
    apiVersion: "test/v1",
    kind: "Thing",
    metadata: { name },
    spec,
    origin: { file: "f.yaml", index: 0 },
  });

  test("creates dependencies first, then detects drift and prunes", async () => {
    const registry = new HandlerRegistry<Ctx>().register(thing);
    const ctx: Ctx = { objects: new Map(), seq: 0 };
    const records = new Map<string, OwnershipRecord>();
    const sink = {
      putRecord: (r: OwnershipRecord) =>
        Promise.resolve(void records.set(`${r.kind}/${r.name}`, r)),
      deleteRecord: (_a: string, k: string, n: string) =>
        Promise.resolve(void records.delete(`${k}/${n}`)),
    };
    const compare = (manifests: ReturnType<typeof manifest>[]) =>
      compareApplication({
        app,
        manifests,
        registry,
        ctx,
        records: [...records.values()],
        ownerOf: (kind, id) =>
          Promise.resolve(
            [...records.values()].find((r) => r.kind === kind && r.externalId === id),
          ),
      });

    const manifests = [
      manifest("child", { value: "c", parentRef: "parent" }),
      manifest("parent", { value: "p" }),
    ];
    let comparison = await compare(manifests);
    expect(comparison.syncStatus).toBe("OutOfSync");
    const plan = planSync(comparison, { prune: false });
    expect(plan.apply.map((level) => level.map((s) => s.resource.ref.name))).toEqual([
      ["parent"],
      ["child"],
    ]);
    const result = await executeSync({ comparison, plan, ctx, sink });
    expect(result.phase).toBe("Succeeded");
    expect(ctx.objects.get(records.get("Thing/child")?.externalId ?? "")?.parent).toBe(
      records.get("Thing/parent")?.externalId,
    );

    comparison = await compare(manifests);
    expect(comparison.syncStatus).toBe("Synced");

    // Out-of-band drift.
    const parentId = records.get("Thing/parent")?.externalId ?? "";
    (ctx.objects.get(parentId) as { value: string }).value = "tampered";
    comparison = await compare(manifests);
    const parent = comparison.resources.find((r) => r.ref.name === "parent");
    expect(parent?.status.reason).toBe("Modified");
    expect(parent?.changes).toEqual([{ path: "/value", op: "replace", from: "tampered", to: "p" }]);

    // Removing from Git requires pruning; without prune nothing is deleted.
    comparison = await compare([manifest("parent", { value: "p" })]);
    expect(comparison.resources.find((r) => r.ref.name === "child")?.status.requiresPruning).toBe(
      true,
    );
    await executeSync({ comparison, plan: planSync(comparison, { prune: false }), ctx, sink });
    expect(ctx.objects.size).toBe(2);
    comparison = await compare([manifest("parent", { value: "p" })]);
    await executeSync({ comparison, plan: planSync(comparison, { prune: true }), ctx, sink });
    expect(ctx.objects.size).toBe(1);
    expect(records.has("Thing/child")).toBe(false);
  });

  test("invalid manifests block pruning", async () => {
    const registry = new HandlerRegistry<Ctx>().register(thing);
    const ctx: Ctx = { objects: new Map([["x", { id: "x", value: "v" }]]), seq: 0 };
    const record: OwnershipRecord = {
      app: "app",
      kind: "Thing",
      name: "old",
      externalId: "x",
      scopeId: "s",
      deletionPolicy: "Delete",
      attributes: {},
      updatedAt: "",
    };
    const comparison = await compareApplication({
      app,
      manifests: [manifest("bad", { value: 1 })],
      registry,
      ctx,
      records: [record],
      ownerOf: () => Promise.resolve(undefined),
    });
    expect(comparison.pruneSafe).toBe(false);
    expect(comparison.conditions.map((c) => c.type)).toContain("InvalidSpecError");
    const plan = planSync(comparison, { prune: true });
    expect(plan.prune.flat()).toHaveLength(0);
    expect(plan.skipped[0]?.message).toContain("unsafe");
  });
});
