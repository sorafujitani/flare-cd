import { sortBy, sortCanonical, toJson, type JsonObject } from "@flare-cd/core";
import * as z from "zod";
import type { CloudflareContext } from "../context.ts";
import {
  accountLive,
  defineCloudflareHandler,
  deleteIgnoringNotFound,
  type CfInput,
} from "./common.ts";

/** Access rules use the API shape, e.g. `{ email_domain: { domain: example.com } }`. */
const AccessRuleSchema = z.record(z.string(), z.unknown());

// ---------------------------------------------------------------- reusable policy

export const AccessPolicySpecSchema = z.object({
  /** Defaults to metadata.name. */
  name: z.string().min(1).optional(),
  decision: z.enum(["allow", "deny", "non_identity", "bypass"]),
  include: z.array(AccessRuleSchema).min(1),
  exclude: z.array(AccessRuleSchema).default([]),
  require: z.array(AccessRuleSchema).default([]),
  sessionDuration: z.string().optional(),
});
export type AccessPolicySpec = z.infer<typeof AccessPolicySpecSchema>;

export interface AccessPolicyLive {
  id: string;
  name: string;
  decision: string;
  include?: unknown[];
  exclude?: unknown[];
  require?: unknown[];
  session_duration?: string;
}

function listPolicies(ctx: CloudflareContext): Promise<AccessPolicyLive[]> {
  return ctx.inventory.get(`access-policies:${ctx.accountId}`, () =>
    ctx.client.list<AccessPolicyLive>(`/accounts/${ctx.accountId}/access/policies`, {
      perPage: 1000,
    }),
  );
}

function policyBody(input: CfInput<AccessPolicySpec>): Record<string, unknown> {
  const { spec } = input;
  return {
    name: spec.name ?? input.manifest.metadata.name,
    decision: spec.decision,
    include: spec.include,
    exclude: spec.exclude,
    require: spec.require,
    ...(spec.sessionDuration ? { session_duration: spec.sessionDuration } : {}),
  };
}

export const accessPolicyHandler = defineCloudflareHandler<AccessPolicySpec, AccessPolicyLive>({
  kind: "AccessPolicy",
  description: "Zero Trust Access reusable policy",
  schema: AccessPolicySpecSchema,
  order: 25,
  deletable: true,
  scopeOf: () => "account",

  async get(record, ctx) {
    const raw = (await listPolicies(ctx)).find((p) => p.id === record.externalId);
    return raw ? accountLive(ctx, raw.id, raw) : null;
  },
  async find(input) {
    const name = input.spec.name ?? input.manifest.metadata.name;
    const raw = (await listPolicies(input.ctx)).find((p) => p.name === name);
    return raw ? accountLive(input.ctx, raw.id, raw) : null;
  },
  desired(input) {
    const { spec } = input;
    const state: JsonObject = {
      name: spec.name ?? input.manifest.metadata.name,
      decision: spec.decision,
      include: sortCanonical(toJson(spec.include) as JsonObject[]),
      exclude: sortCanonical(toJson(spec.exclude) as JsonObject[]),
      require: sortCanonical(toJson(spec.require) as JsonObject[]),
    };
    if (spec.sessionDuration) state.sessionDuration = spec.sessionDuration;
    return state;
  },
  observe(live, input) {
    const { raw } = live;
    const state: JsonObject = {
      name: raw.name,
      decision: raw.decision,
      include: sortCanonical(toJson(raw.include ?? []) as JsonObject[]),
      exclude: sortCanonical(toJson(raw.exclude ?? []) as JsonObject[]),
      require: sortCanonical(toJson(raw.require ?? []) as JsonObject[]),
    };
    if (input.spec.sessionDuration) state.sessionDuration = raw.session_duration ?? null;
    return state;
  },
  async create(input) {
    const { ctx } = input;
    const raw = await ctx.client.request<AccessPolicyLive>(
      "POST",
      `/accounts/${ctx.accountId}/access/policies`,
      {
        body: policyBody(input),
      },
    );
    ctx.inventory.invalidate(`access-policies:`);
    return { live: accountLive(ctx, raw.id, raw) };
  },
  async update(live, input) {
    const { ctx } = input;
    const raw = await ctx.client.request<AccessPolicyLive>(
      "PUT",
      `/accounts/${ctx.accountId}/access/policies/${live.externalId}`,
      { body: policyBody(input) },
    );
    ctx.inventory.invalidate(`access-policies:`);
    return { live: accountLive(ctx, raw.id, raw) };
  },
  async delete(record, ctx) {
    await deleteIgnoringNotFound(() =>
      ctx.client.request(
        "DELETE",
        `/accounts/${ctx.accountId}/access/policies/${record.externalId}`,
      ),
    );
    ctx.inventory.invalidate(`access-policies:`);
  },
});

// ---------------------------------------------------------------- application

const PolicyAttachmentSchema = z
  .object({
    /** metadata.name of an AccessPolicy in the same Application. */
    policyRef: z.string().optional(),
    /** Id of a policy managed elsewhere. */
    policyId: z.string().optional(),
    precedence: z.number().int().min(1).optional(),
  })
  .refine((p) => (p.policyRef === undefined) !== (p.policyId === undefined), {
    message: "exactly one of policyRef or policyId must be set",
  });

export const AccessApplicationSpecSchema = z.object({
  /** Defaults to metadata.name. */
  name: z.string().min(1).optional(),
  domain: z.string().min(1),
  type: z
    .enum([
      "self_hosted",
      "saas",
      "ssh",
      "vnc",
      "app_launcher",
      "warp",
      "biso",
      "bookmark",
      "dash_sso",
    ])
    .default("self_hosted"),
  sessionDuration: z.string().optional(),
  allowedIdps: z.array(z.string()).optional(),
  autoRedirectToIdentity: z.boolean().optional(),
  appLauncherVisible: z.boolean().optional(),
  policies: z.array(PolicyAttachmentSchema).default([]),
});
export type AccessApplicationSpec = z.infer<typeof AccessApplicationSpecSchema>;

export interface AccessApplicationLive {
  id: string;
  name: string;
  domain?: string;
  type?: string;
  session_duration?: string;
  allowed_idps?: string[];
  auto_redirect_to_identity?: boolean;
  app_launcher_visible?: boolean;
  policies?: { id: string; precedence?: number; name?: string }[];
}

function listApps(ctx: CloudflareContext): Promise<AccessApplicationLive[]> {
  return ctx.inventory.get(`access-apps:${ctx.accountId}`, () =>
    ctx.client.list<AccessApplicationLive>(`/accounts/${ctx.accountId}/access/apps`, {
      perPage: 1000,
    }),
  );
}

function desiredPolicies(
  input: CfInput<AccessApplicationSpec>,
  resolve: (name: string) => string,
): JsonObject[] {
  return sortBy(
    input.spec.policies.map((p, index) => ({
      id: p.policyId ?? resolve(p.policyRef as string),
      precedence: p.precedence ?? index + 1,
    })),
    (p) => p.precedence,
  );
}

function appBody(input: CfInput<AccessApplicationSpec>): Record<string, unknown> {
  const { spec } = input;
  return {
    name: spec.name ?? input.manifest.metadata.name,
    domain: spec.domain,
    type: spec.type,
    session_duration: spec.sessionDuration,
    allowed_idps: spec.allowedIdps,
    auto_redirect_to_identity: spec.autoRedirectToIdentity,
    app_launcher_visible: spec.appLauncherVisible,
    policies: desiredPolicies(input, (name) => input.refs.require("AccessPolicy", name)),
  };
}

export const accessApplicationHandler = defineCloudflareHandler<
  AccessApplicationSpec,
  AccessApplicationLive
>({
  kind: "AccessApplication",
  description: "Zero Trust Access application protecting a hostname",
  schema: AccessApplicationSpecSchema,
  order: 30,
  deletable: true,
  scopeOf: () => "account",
  dependencies: (spec) =>
    spec.policies.flatMap((p) =>
      p.policyRef ? [{ kind: "AccessPolicy", name: p.policyRef }] : [],
    ),

  async get(record, ctx) {
    const raw = (await listApps(ctx)).find((a) => a.id === record.externalId);
    return raw ? accountLive(ctx, raw.id, raw) : null;
  },
  async find(input) {
    const domain = input.spec.domain.toLowerCase();
    const raw = (await listApps(input.ctx)).find(
      (a) => a.domain?.toLowerCase() === domain && a.type === input.spec.type,
    );
    return raw ? accountLive(input.ctx, raw.id, raw) : null;
  },
  desired(input) {
    const { spec } = input;
    const state: JsonObject = {
      name: spec.name ?? input.manifest.metadata.name,
      domain: spec.domain.toLowerCase(),
      type: spec.type,
      policies: desiredPolicies(input, (name) => input.refs.placeholder("AccessPolicy", name)),
    };
    if (spec.sessionDuration !== undefined) state.sessionDuration = spec.sessionDuration;
    if (spec.allowedIdps !== undefined) state.allowedIdps = [...spec.allowedIdps].sort();
    if (spec.autoRedirectToIdentity !== undefined)
      state.autoRedirectToIdentity = spec.autoRedirectToIdentity;
    if (spec.appLauncherVisible !== undefined) state.appLauncherVisible = spec.appLauncherVisible;
    return state;
  },
  observe(live, input) {
    const { raw } = live;
    const { spec } = input;
    const state: JsonObject = {
      name: raw.name,
      domain: (raw.domain ?? "").toLowerCase(),
      type: raw.type ?? "self_hosted",
      policies: sortBy(
        (raw.policies ?? []).map((p, index) => ({
          id: p.id,
          precedence: p.precedence ?? index + 1,
        })),
        (p) => p.precedence,
      ),
    };
    if (spec.sessionDuration !== undefined) state.sessionDuration = raw.session_duration ?? null;
    if (spec.allowedIdps !== undefined) state.allowedIdps = [...(raw.allowed_idps ?? [])].sort();
    if (spec.autoRedirectToIdentity !== undefined)
      state.autoRedirectToIdentity = raw.auto_redirect_to_identity ?? false;
    if (spec.appLauncherVisible !== undefined)
      state.appLauncherVisible = raw.app_launcher_visible ?? true;
    return state;
  },
  async create(input) {
    const { ctx } = input;
    const raw = await ctx.client.request<AccessApplicationLive>(
      "POST",
      `/accounts/${ctx.accountId}/access/apps`,
      {
        body: appBody(input),
      },
    );
    ctx.inventory.invalidate(`access-apps:`);
    return { live: accountLive(ctx, raw.id, raw) };
  },
  async update(live, input) {
    const { ctx } = input;
    const raw = await ctx.client.request<AccessApplicationLive>(
      "PUT",
      `/accounts/${ctx.accountId}/access/apps/${live.externalId}`,
      { body: appBody(input) },
    );
    ctx.inventory.invalidate(`access-apps:`);
    return { live: accountLive(ctx, raw.id, raw) };
  },
  async delete(record, ctx) {
    await deleteIgnoringNotFound(() =>
      ctx.client.request("DELETE", `/accounts/${ctx.accountId}/access/apps/${record.externalId}`),
    );
    ctx.inventory.invalidate(`access-apps:`);
  },
});
