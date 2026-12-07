import {
  projectOnto,
  toJson,
  type JsonObject,
  type LiveObject,
  type OwnershipRecord,
} from "@flare-cd/core";
import * as z from "zod";
import type { CloudflareContext } from "../context.ts";
import {
  assertMutable,
  defineCloudflareHandler,
  deleteIgnoringNotFound,
  type CfInput,
} from "./common.ts";

/** Rule fields mirror the Rulesets API (snake_case) so expressions can be copied as-is. */
const RuleSchema = z.looseObject({
  action: z.string().min(1),
  expression: z.string().min(1),
  description: z.string().optional(),
  enabled: z.boolean().optional(),
  ref: z.string().optional(),
  action_parameters: z.record(z.string(), z.unknown()).optional(),
  logging: z.object({ enabled: z.boolean() }).optional(),
  ratelimit: z.record(z.string(), z.unknown()).optional(),
});

export const RulesetSpecSchema = z
  .object({
    /** Zone name for zone-level rulesets; omit for account-level rulesets. */
    zone: z.string().min(1).optional(),
    name: z.string().min(1),
    description: z.string().optional(),
    /** `zone`/`root` manage the phase entrypoint; `custom` manages a standalone ruleset. */
    kind: z.enum(["zone", "root", "custom"]).optional(),
    phase: z.string().min(1),
    rules: z.array(RuleSchema).default([]),
  })
  .refine(
    (spec) => (spec.kind ?? (spec.zone ? "zone" : "root")) !== "zone" || spec.zone !== undefined,
    {
      message: "kind zone requires spec.zone",
    },
  );
export type RulesetSpec = z.infer<typeof RulesetSpecSchema>;
type Rule = z.infer<typeof RuleSchema>;

export interface RulesetLive {
  id: string;
  name: string;
  description?: string;
  kind: string;
  phase: string;
  rules?: (Record<string, unknown> & { id?: string; action?: string; expression?: string })[];
}

const coreRuleFields = new Set(["action", "expression", "description", "enabled"]);

function rulesetKind(spec: RulesetSpec): "zone" | "root" | "custom" {
  return spec.kind ?? (spec.zone ? "zone" : "root");
}

async function basePath(
  input: CfInput<RulesetSpec>,
): Promise<{ base: string; scopeId: string; scopeName: string }> {
  if (input.spec.zone) {
    const zone = await input.ctx.zones.byName(input.spec.zone);
    return { base: `/zones/${zone.id}`, scopeId: zone.id, scopeName: zone.name };
  }
  return {
    base: `/accounts/${input.ctx.accountId}`,
    scopeId: input.ctx.accountId,
    scopeName: "account",
  };
}

function recordBase(record: OwnershipRecord): string {
  const base = record.attributes.base;
  return typeof base === "string" ? base : `/zones/${record.scopeId}`;
}

function normalizeRule(rule: Rule | Record<string, unknown>, declared?: Rule): JsonObject {
  const out: JsonObject = {
    action: typeof rule.action === "string" ? rule.action : "",
    expression: typeof rule.expression === "string" ? rule.expression.trim() : "",
    description: typeof rule.description === "string" ? rule.description : "",
    enabled: rule.enabled !== false,
  };
  const shape = declared ?? (rule as Rule);
  for (const key of Object.keys(shape)) {
    if (coreRuleFields.has(key)) continue;
    if (rule[key] !== undefined)
      out[key] = declared ? projectOnto(rule[key], declared[key]) : toJson(rule[key]);
  }
  return out;
}

function body(spec: RulesetSpec, includeKind: boolean): Record<string, unknown> {
  return {
    name: spec.name,
    description: spec.description ?? "",
    ...(includeKind ? { kind: rulesetKind(spec), phase: spec.phase } : {}),
    rules: spec.rules,
  };
}

function toLive(
  raw: RulesetLive,
  scope: { scopeId: string; scopeName: string },
): LiveObject<RulesetLive> {
  return { externalId: raw.id, scopeId: scope.scopeId, scopeName: scope.scopeName, raw };
}

async function getRuleset(
  ctx: CloudflareContext,
  base: string,
  id: string,
): Promise<RulesetLive | null> {
  return ctx.inventory.get(`ruleset:${base}:${id}`, () =>
    ctx.client.requestOrNull<RulesetLive>("GET", `${base}/rulesets/${id}`),
  );
}

export const rulesetHandler = defineCloudflareHandler<RulesetSpec, RulesetLive>({
  kind: "Ruleset",
  description:
    "WAF / transform / redirect rules (Rulesets engine phase entrypoint or custom ruleset)",
  schema: RulesetSpecSchema,
  order: 50,
  deletable: true,
  zonesOf: (spec) => (spec.zone ? [spec.zone] : []),
  scopeOf: (spec) => spec.zone ?? "account",

  async get(record, ctx) {
    const raw = await getRuleset(ctx, recordBase(record), record.externalId);
    return raw ? { externalId: raw.id, scopeId: record.scopeId, raw } : null;
  },

  async find(input) {
    const scope = await basePath(input);
    const { client, inventory } = input.ctx;
    if (rulesetKind(input.spec) !== "custom") {
      const raw = await inventory.get(`ruleset-entry:${scope.base}:${input.spec.phase}`, () =>
        client.requestOrNull<RulesetLive>(
          "GET",
          `${scope.base}/rulesets/phases/${input.spec.phase}/entrypoint`,
        ),
      );
      return raw ? toLive(raw, scope) : null;
    }
    const list = await inventory.get(`rulesets:${scope.base}`, () =>
      // Cursor-paginated through result_info.cursors.after, at most 50 per page.
      client.list<RulesetLive>(`${scope.base}/rulesets`, { pagination: "cursor", perPage: 50 }),
    );
    const summary = list.find(
      (r) => r.kind === "custom" && r.phase === input.spec.phase && r.name === input.spec.name,
    );
    if (!summary) return null;
    const raw = await getRuleset(input.ctx, scope.base, summary.id);
    return raw ? toLive(raw, scope) : null;
  },

  desired(input) {
    const { spec } = input;
    const state: JsonObject = {
      kind: rulesetKind(spec),
      phase: spec.phase,
      rules: spec.rules.map((rule) => normalizeRule(rule)),
    };
    if (rulesetKind(spec) === "custom") state.name = spec.name;
    if (spec.description !== undefined) state.description = spec.description;
    return state;
  },

  observe(live, input) {
    const { raw } = live;
    const state: JsonObject = {
      kind: raw.kind,
      phase: raw.phase,
      rules: (raw.rules ?? []).map((rule, index) => normalizeRule(rule, input.spec.rules[index])),
    };
    if (rulesetKind(input.spec) === "custom") state.name = raw.name;
    if (input.spec.description !== undefined) state.description = raw.description ?? "";
    return state;
  },

  async create(input) {
    const scope = await basePath(input);
    const { client, inventory } = input.ctx;
    const raw =
      rulesetKind(input.spec) === "custom"
        ? await client.request<RulesetLive>("POST", `${scope.base}/rulesets`, {
            body: body(input.spec, true),
          })
        : await client.request<RulesetLive>(
            "PUT",
            `${scope.base}/rulesets/phases/${input.spec.phase}/entrypoint`,
            {
              body: body(input.spec, false),
            },
          );
    inventory.invalidate(`ruleset`);
    return { live: toLive(raw, scope), attributes: { base: scope.base } };
  },

  async update(live, input, changes) {
    assertMutable("Ruleset", changes, ["kind", "phase"]);
    const scope = await basePath(input);
    const { client, inventory } = input.ctx;
    const raw =
      rulesetKind(input.spec) === "custom"
        ? await client.request<RulesetLive>("PUT", `${scope.base}/rulesets/${live.externalId}`, {
            body: body(input.spec, false),
          })
        : await client.request<RulesetLive>(
            "PUT",
            `${scope.base}/rulesets/phases/${input.spec.phase}/entrypoint`,
            {
              body: body(input.spec, false),
            },
          );
    inventory.invalidate(`ruleset`);
    return { live: toLive(raw, scope), attributes: { base: scope.base } };
  },

  async delete(record, ctx) {
    await deleteIgnoringNotFound(() =>
      ctx.client.request("DELETE", `${recordBase(record)}/rulesets/${record.externalId}`),
    );
    ctx.inventory.invalidate(`ruleset`);
  },
});
