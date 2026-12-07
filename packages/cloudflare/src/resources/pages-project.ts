import type { JsonObject, LiveObject } from "@flare-cd/core";
import * as z from "zod";
import type { CloudflareContext } from "../context.ts";
import {
  accountLive,
  assertMutable,
  changedFields,
  defineCloudflareHandler,
  deleteIgnoringNotFound,
} from "./common.ts";

export const PagesProjectSpecSchema = z.object({
  /** Defaults to metadata.name. */
  name: z.string().min(1).optional(),
  productionBranch: z.string().min(1),
  buildConfig: z
    .object({
      buildCommand: z.string().optional(),
      destinationDir: z.string().optional(),
      rootDir: z.string().optional(),
    })
    .optional(),
  /** Custom domains attached to the project. */
  domains: z.array(z.string().min(1)).default([]),
});
export type PagesProjectSpec = z.infer<typeof PagesProjectSpecSchema>;

interface PagesDomain {
  id?: string;
  name: string;
  /** initializing | pending | active | deactivated | blocked | error */
  status?: string;
}

const failedDomainStatuses = new Set(["error", "blocked", "deactivated"]);

export interface PagesProjectLive {
  name: string;
  production_branch?: string;
  subdomain?: string;
  build_config?: {
    build_command?: string | null;
    destination_dir?: string | null;
    root_dir?: string | null;
  };
  customDomains: PagesDomain[];
}

function listProjects(ctx: CloudflareContext): Promise<Omit<PagesProjectLive, "customDomains">[]> {
  return ctx.inventory.get(`pages:${ctx.accountId}`, () =>
    ctx.client.list<Omit<PagesProjectLive, "customDomains">>(
      `/accounts/${ctx.accountId}/pages/projects`,
      // The documented per_page maximum for projects is 10.
      { perPage: 10 },
    ),
  );
}

async function load(
  ctx: CloudflareContext,
  name: string,
): Promise<LiveObject<PagesProjectLive> | null> {
  const project = (await listProjects(ctx)).find((p) => p.name === name);
  if (!project) return null;
  const domains = await ctx.inventory.get(`pages-domains:${ctx.accountId}:${name}`, () =>
    ctx.client.list<PagesDomain>(`/accounts/${ctx.accountId}/pages/projects/${name}/domains`, {
      perPage: 25,
    }),
  );
  return accountLive(ctx, name, { ...project, customDomains: domains });
}

function buildConfigBody(spec: PagesProjectSpec): Record<string, unknown> | undefined {
  if (!spec.buildConfig) return undefined;
  return {
    build_command: spec.buildConfig.buildCommand,
    destination_dir: spec.buildConfig.destinationDir,
    root_dir: spec.buildConfig.rootDir,
  };
}

async function syncDomains(
  ctx: CloudflareContext,
  name: string,
  wanted: string[],
  current: PagesDomain[],
): Promise<void> {
  const base = `/accounts/${ctx.accountId}/pages/projects/${name}/domains`;
  const have = new Set(current.map((d) => d.name.toLowerCase()));
  const want = new Set(wanted.map((d) => d.toLowerCase()));
  for (const domain of want)
    if (!have.has(domain)) await ctx.client.request("POST", base, { body: { name: domain } });
  for (const domain of have) {
    if (!want.has(domain))
      await deleteIgnoringNotFound(() => ctx.client.request("DELETE", `${base}/${domain}`));
  }
  ctx.inventory.invalidate(`pages-domains:${ctx.accountId}:${name}`);
}

export const pagesProjectHandler = defineCloudflareHandler<PagesProjectSpec, PagesProjectLive>({
  kind: "PagesProject",
  description: "Cloudflare Pages project and its custom domains (deployments stay in CI)",
  schema: PagesProjectSpecSchema,
  order: 45,
  deletable: true,
  scopeOf: () => "account",

  get: (record, ctx) => load(ctx, record.externalId),
  find: (input) => load(input.ctx, input.spec.name ?? input.manifest.metadata.name),

  desired(input) {
    const { spec } = input;
    const state: JsonObject = {
      name: spec.name ?? input.manifest.metadata.name,
      productionBranch: spec.productionBranch,
      domains: spec.domains.map((d) => d.toLowerCase()).sort(),
    };
    if (spec.buildConfig) {
      state.buildConfig = {
        buildCommand: spec.buildConfig.buildCommand ?? "",
        destinationDir: spec.buildConfig.destinationDir ?? "",
        rootDir: spec.buildConfig.rootDir ?? "",
      };
    }
    return state;
  },
  observe(live, input) {
    const { raw } = live;
    const state: JsonObject = {
      name: raw.name,
      productionBranch: raw.production_branch ?? null,
      domains: raw.customDomains.map((d) => d.name.toLowerCase()).sort(),
    };
    if (input.spec.buildConfig) {
      state.buildConfig = {
        buildCommand: raw.build_config?.build_command ?? "",
        destinationDir: raw.build_config?.destination_dir ?? "",
        rootDir: raw.build_config?.root_dir ?? "",
      };
    }
    return state;
  },
  health(live) {
    const pending = live.raw.customDomains.filter((d) => d.status && d.status !== "active");
    if (pending.length === 0) return { status: "Healthy" };
    return {
      status: pending.some((d) => failedDomainStatuses.has(d.status ?? ""))
        ? "Degraded"
        : "Progressing",
      message: pending.map((d) => `${d.name}: ${d.status}`).join(", "),
    };
  },
  async create(input) {
    const { ctx, spec } = input;
    const name = spec.name ?? input.manifest.metadata.name;
    await ctx.client.request("POST", `/accounts/${ctx.accountId}/pages/projects`, {
      body: { name, production_branch: spec.productionBranch, build_config: buildConfigBody(spec) },
    });
    ctx.inventory.invalidate(`pages:`);
    await syncDomains(ctx, name, spec.domains, []);
    const live = await load(ctx, name);
    if (!live) throw new Error(`Pages project ${name} not visible after creation`);
    return { live };
  },
  async update(live, input, changes) {
    assertMutable("PagesProject", changes, ["name"]);
    const { ctx, spec } = input;
    const fields = changedFields(changes);
    if (fields.has("productionBranch") || fields.has("buildConfig")) {
      await ctx.client.request(
        "PATCH",
        `/accounts/${ctx.accountId}/pages/projects/${live.externalId}`,
        {
          body: { production_branch: spec.productionBranch, build_config: buildConfigBody(spec) },
        },
      );
      ctx.inventory.invalidate(`pages:`);
    }
    if (fields.has("domains"))
      await syncDomains(ctx, live.externalId, spec.domains, live.raw.customDomains);
    return { live: (await load(ctx, live.externalId)) ?? live };
  },
  async delete(record, ctx) {
    await deleteIgnoringNotFound(() =>
      ctx.client.request(
        "DELETE",
        `/accounts/${ctx.accountId}/pages/projects/${record.externalId}`,
      ),
    );
    ctx.inventory.invalidate(`pages`);
  },
});
