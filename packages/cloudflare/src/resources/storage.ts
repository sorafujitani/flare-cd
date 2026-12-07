import * as z from "zod";
import type { CloudflareContext } from "../context.ts";
import {
  accountLive,
  assertMutable,
  defineCloudflareHandler,
  deleteIgnoringNotFound,
} from "./common.ts";

// ---------------------------------------------------------------- KV namespace

export const KvNamespaceSpecSchema = z.object({
  /** Defaults to metadata.name. */
  title: z.string().min(1).optional(),
});
export type KvNamespaceSpec = z.infer<typeof KvNamespaceSpecSchema>;

export interface KvNamespaceLive {
  id: string;
  title: string;
}

function listKv(ctx: CloudflareContext): Promise<KvNamespaceLive[]> {
  return ctx.inventory.get(`kv:${ctx.accountId}`, () =>
    ctx.client.list<KvNamespaceLive>(`/accounts/${ctx.accountId}/storage/kv/namespaces`, {
      perPage: 1000,
    }),
  );
}

export const kvNamespaceHandler = defineCloudflareHandler<KvNamespaceSpec, KvNamespaceLive>({
  kind: "KVNamespace",
  description: "Workers KV namespace",
  schema: KvNamespaceSpecSchema,
  order: 20,
  deletable: true,
  scopeOf: () => "account",

  async get(record, ctx) {
    const raw = (await listKv(ctx)).find((n) => n.id === record.externalId);
    return raw ? accountLive(ctx, raw.id, raw) : null;
  },
  async find(input) {
    const title = input.spec.title ?? input.manifest.metadata.name;
    const raw = (await listKv(input.ctx)).find((n) => n.title === title);
    return raw ? accountLive(input.ctx, raw.id, raw) : null;
  },
  desired: (input) => ({ title: input.spec.title ?? input.manifest.metadata.name }),
  observe: (live) => ({ title: live.raw.title }),
  async create(input) {
    const { ctx } = input;
    const raw = await ctx.client.request<KvNamespaceLive>(
      "POST",
      `/accounts/${ctx.accountId}/storage/kv/namespaces`,
      {
        body: { title: input.spec.title ?? input.manifest.metadata.name },
      },
    );
    ctx.inventory.invalidate(`kv:`);
    return { live: accountLive(ctx, raw.id, raw) };
  },
  async update(live, input) {
    const { ctx } = input;
    const title = input.spec.title ?? input.manifest.metadata.name;
    await ctx.client.request(
      "PUT",
      `/accounts/${ctx.accountId}/storage/kv/namespaces/${live.externalId}`,
      { body: { title } },
    );
    ctx.inventory.invalidate(`kv:`);
    return { live: accountLive(ctx, live.externalId, { ...live.raw, title }) };
  },
  async delete(record, ctx) {
    await deleteIgnoringNotFound(() =>
      ctx.client.request(
        "DELETE",
        `/accounts/${ctx.accountId}/storage/kv/namespaces/${record.externalId}`,
      ),
    );
    ctx.inventory.invalidate(`kv:`);
  },
});

// ---------------------------------------------------------------- R2 bucket

export const R2BucketSpecSchema = z.object({
  /** Defaults to metadata.name. */
  name: z.string().min(3).max(63).optional(),
  /** Only used on creation; R2 ignores hints for re-created bucket names. */
  locationHint: z.enum(["apac", "eeur", "enam", "weur", "wnam", "oc"]).optional(),
  storageClass: z.enum(["Standard", "InfrequentAccess"]).optional(),
  jurisdiction: z.enum(["default", "eu", "us", "fedramp", "fedramp-high"]).default("default"),
});
export type R2BucketSpec = z.infer<typeof R2BucketSpecSchema>;

export interface R2BucketLive {
  name: string;
  location?: string;
  storage_class?: string;
  jurisdiction?: string;
}

function r2Headers(jurisdiction: string): Record<string, string> {
  return jurisdiction === "default" ? {} : { "cf-r2-jurisdiction": jurisdiction };
}

/** External id: bucket name, prefixed by jurisdiction outside the default one. */
export function r2ExternalId(name: string, jurisdiction: string): string {
  return jurisdiction === "default" ? name : `${jurisdiction}/${name}`;
}

export function r2BucketName(externalId: string): string {
  return externalId.includes("/") ? externalId.slice(externalId.indexOf("/") + 1) : externalId;
}

function listR2(ctx: CloudflareContext, jurisdiction: string): Promise<R2BucketLive[]> {
  return ctx.inventory.get(`r2:${ctx.accountId}:${jurisdiction}`, () =>
    // Cursor pagination via result_info.cursor; the result is `{ buckets }`.
    ctx.client.list<R2BucketLive>(`/accounts/${ctx.accountId}/r2/buckets`, {
      pagination: "cursor",
      perPage: 1000,
      headers: r2Headers(jurisdiction),
      select: (result) => (result as { buckets?: R2BucketLive[] } | null)?.buckets ?? [],
    }),
  );
}

export const r2BucketHandler = defineCloudflareHandler<R2BucketSpec, R2BucketLive>({
  kind: "R2Bucket",
  description: "R2 object storage bucket",
  schema: R2BucketSpecSchema,
  order: 20,
  deletable: true,
  scopeOf: () => "account",

  async get(record, ctx) {
    const jurisdiction =
      typeof record.attributes.jurisdiction === "string"
        ? record.attributes.jurisdiction
        : "default";
    const name = r2BucketName(record.externalId);
    const raw = (await listR2(ctx, jurisdiction)).find((b) => b.name === name);
    return raw ? accountLive(ctx, record.externalId, { ...raw, jurisdiction }) : null;
  },
  async find(input) {
    const name = input.spec.name ?? input.manifest.metadata.name;
    const raw = (await listR2(input.ctx, input.spec.jurisdiction)).find((b) => b.name === name);
    return raw
      ? accountLive(input.ctx, r2ExternalId(name, input.spec.jurisdiction), {
          ...raw,
          jurisdiction: input.spec.jurisdiction,
        })
      : null;
  },
  // locationHint is not diffed: the bucket's actual `location` may differ from
  // the hint (hints are only honored the first time a bucket name is created),
  // which would otherwise be a drift no update can resolve.
  desired(input) {
    const { spec } = input;
    return {
      name: spec.name ?? input.manifest.metadata.name,
      jurisdiction: spec.jurisdiction,
      ...(spec.storageClass ? { storageClass: spec.storageClass } : {}),
    };
  },
  observe(live, input) {
    return {
      name: live.raw.name,
      jurisdiction: live.raw.jurisdiction ?? "default",
      ...(input.spec.storageClass ? { storageClass: live.raw.storage_class ?? "Standard" } : {}),
    };
  },
  async create(input) {
    const { ctx, spec } = input;
    const name = spec.name ?? input.manifest.metadata.name;
    const raw = await ctx.client.request<R2BucketLive>(
      "POST",
      `/accounts/${ctx.accountId}/r2/buckets`,
      {
        body: { name, locationHint: spec.locationHint, storageClass: spec.storageClass },
        headers: r2Headers(spec.jurisdiction),
      },
    );
    ctx.inventory.invalidate(`r2:`);
    return {
      live: accountLive(ctx, r2ExternalId(name, spec.jurisdiction), {
        ...raw,
        name,
        jurisdiction: spec.jurisdiction,
      }),
      attributes: { jurisdiction: spec.jurisdiction },
    };
  },
  async update(live, input, changes) {
    assertMutable("R2Bucket", changes, ["name", "jurisdiction"]);
    const { ctx, spec } = input;
    if (spec.storageClass) {
      await ctx.client.request("PATCH", `/accounts/${ctx.accountId}/r2/buckets/${live.raw.name}`, {
        headers: { ...r2Headers(spec.jurisdiction), "cf-r2-storage-class": spec.storageClass },
      });
    }
    ctx.inventory.invalidate(`r2:`);
    return {
      live: accountLive(ctx, live.externalId, { ...live.raw, storage_class: spec.storageClass }),
      attributes: { jurisdiction: spec.jurisdiction },
    };
  },
  async delete(record, ctx) {
    const jurisdiction =
      typeof record.attributes.jurisdiction === "string"
        ? record.attributes.jurisdiction
        : "default";
    await deleteIgnoringNotFound(() =>
      ctx.client.request(
        "DELETE",
        `/accounts/${ctx.accountId}/r2/buckets/${r2BucketName(record.externalId)}`,
        {
          headers: r2Headers(jurisdiction),
        },
      ),
    );
    ctx.inventory.invalidate(`r2:`);
  },
});

// ---------------------------------------------------------------- D1 database

export const D1DatabaseSpecSchema = z.object({
  /** Defaults to metadata.name. */
  name: z.string().min(1).optional(),
  /** Only used on creation. */
  primaryLocationHint: z.enum(["wnam", "enam", "weur", "eeur", "apac", "oc"]).optional(),
});
export type D1DatabaseSpec = z.infer<typeof D1DatabaseSpecSchema>;

export interface D1DatabaseLive {
  uuid: string;
  name: string;
  version?: string;
  created_at?: string;
}

function listD1(ctx: CloudflareContext): Promise<D1DatabaseLive[]> {
  return ctx.inventory.get(`d1:${ctx.accountId}`, () =>
    ctx.client.list<D1DatabaseLive>(`/accounts/${ctx.accountId}/d1/database`, { perPage: 1000 }),
  );
}

export const d1DatabaseHandler = defineCloudflareHandler<D1DatabaseSpec, D1DatabaseLive>({
  kind: "D1Database",
  description: "D1 serverless SQL database (schema migrations stay in CI)",
  schema: D1DatabaseSpecSchema,
  order: 20,
  deletable: true,
  scopeOf: () => "account",

  async get(record, ctx) {
    const raw = (await listD1(ctx)).find((d) => d.uuid === record.externalId);
    return raw ? accountLive(ctx, raw.uuid, raw) : null;
  },
  async find(input) {
    const name = input.spec.name ?? input.manifest.metadata.name;
    const raw = (await listD1(input.ctx)).find((d) => d.name === name);
    return raw ? accountLive(input.ctx, raw.uuid, raw) : null;
  },
  desired: (input) => ({ name: input.spec.name ?? input.manifest.metadata.name }),
  observe: (live) => ({ name: live.raw.name }),
  async create(input) {
    const { ctx, spec } = input;
    const raw = await ctx.client.request<D1DatabaseLive>(
      "POST",
      `/accounts/${ctx.accountId}/d1/database`,
      {
        body: {
          name: spec.name ?? input.manifest.metadata.name,
          primary_location_hint: spec.primaryLocationHint,
        },
      },
    );
    ctx.inventory.invalidate(`d1:`);
    return { live: accountLive(ctx, raw.uuid, raw) };
  },
  update(live, _input, changes) {
    assertMutable("D1Database", changes, ["name"]);
    return Promise.resolve({ live });
  },
  async delete(record, ctx) {
    await deleteIgnoringNotFound(() =>
      ctx.client.request("DELETE", `/accounts/${ctx.accountId}/d1/database/${record.externalId}`),
    );
    ctx.inventory.invalidate(`d1:`);
  },
});
