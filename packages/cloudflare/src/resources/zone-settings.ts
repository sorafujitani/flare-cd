import {
  isPlainObject,
  projectOnto,
  toJson,
  type Json,
  type JsonObject,
  type LiveObject,
} from "@flare-cd/core";
import * as z from "zod";
import { isNotFound } from "../client.ts";
import type { CloudflareContext, Zone } from "../context.ts";
import { changedFields, defineCloudflareHandler } from "./common.ts";

export const ZoneSettingsSpecSchema = z.object({
  zone: z.string().min(1),
  /** Setting id → value, e.g. `ssl: strict`, `always_use_https: "on"`, `min_tls_version: "1.2"`. */
  settings: z
    .record(z.string(), z.unknown())
    .refine((s) => Object.keys(s).length > 0, "at least one setting is required"),
});
export type ZoneSettingsSpec = z.infer<typeof ZoneSettingsSpecSchema>;

export interface ZoneSettingsLive {
  zone: Zone;
  /** Values of the settings declared in the spec; absent when the setting id is unknown. */
  settings: Record<string, unknown>;
}

interface SettingEntry {
  id: string;
  value: unknown;
}

/**
 * Reads settings one by one: `GET /zones/{id}/settings` (all settings) is
 * deprecated in favour of per-setting reads.
 */
async function readSettings(
  ctx: CloudflareContext,
  zoneId: string,
  keys: Iterable<string>,
): Promise<Record<string, unknown>> {
  const entries = await Promise.all(
    [...keys].map(async (key) => {
      const entry = await ctx.inventory.get(`settings:${zoneId}:${key}`, () =>
        ctx.client
          .request<SettingEntry>("GET", `/zones/${zoneId}/settings/${encodeURIComponent(key)}`)
          .catch((error: unknown) => {
            if (isNotFound(error)) return null;
            throw error;
          }),
      );
      return [key, entry] as const;
    }),
  );
  const settings: Record<string, unknown> = {};
  for (const [key, entry] of entries) if (entry) settings[key] = entry.value;
  return settings;
}

async function load(
  ctx: CloudflareContext,
  zone: Zone,
  keys: Iterable<string>,
): Promise<LiveObject<ZoneSettingsLive>> {
  const settings = await readSettings(ctx, zone.id, keys);
  return { externalId: zone.id, scopeId: zone.id, scopeName: zone.name, raw: { zone, settings } };
}

function missingKeys(live: ZoneSettingsLive, spec: ZoneSettingsSpec): string[] {
  return Object.keys(spec.settings).filter((key) => !(key in live.settings));
}

function deepMerge(base: unknown, patch: unknown): Json {
  if (!isPlainObject(base) || !isPlainObject(patch)) return toJson(patch);
  const out: JsonObject = toJson(base) as JsonObject;
  for (const [key, value] of Object.entries(patch)) out[key] = deepMerge(base[key], value);
  return out;
}

/**
 * Manages a set of zone settings. Settings always exist, so the first sync
 * adopts them; pruning releases ownership without resetting values.
 */
export const zoneSettingsHandler = defineCloudflareHandler<ZoneSettingsSpec, ZoneSettingsLive>({
  kind: "ZoneSettings",
  description: "Zone-level settings (SSL mode, HTTPS rewrites, TLS version, ...)",
  schema: ZoneSettingsSpecSchema,
  order: 10,
  deletable: false,
  zonesOf: (spec) => [spec.zone],
  scopeOf: (spec) => spec.zone,

  async get(record, ctx) {
    // The record carries no setting ids; observe() reads the declared ones.
    const zone = await ctx.zones.byId(record.scopeId);
    return zone ? load(ctx, zone, []) : null;
  },

  async find(input) {
    const zone = await input.ctx.zones.byName(input.spec.zone);
    return load(input.ctx, zone, Object.keys(input.spec.settings));
  },

  desired: (input) => toJson(input.spec.settings),

  async observe(live, input) {
    const settings = {
      ...live.raw.settings,
      ...(await readSettings(input.ctx, live.scopeId, missingKeys(live.raw, input.spec))),
    };
    const state: JsonObject = {};
    for (const [key, value] of Object.entries(input.spec.settings)) {
      state[key] = key in settings ? projectOnto(settings[key], value) : null;
    }
    return state;
  },

  async create(input) {
    const zone = await input.ctx.zones.byName(input.spec.zone);
    const live = await load(input.ctx, zone, Object.keys(input.spec.settings));
    return this.update(
      live,
      input,
      Object.keys(input.spec.settings).map((key) => ({ path: `/${key}`, op: "replace" })),
    );
  },

  async update(live, input, changes) {
    const { ctx, spec } = input;
    const keys = changes.length > 0 ? changedFields(changes) : new Set(Object.keys(spec.settings));
    const current = {
      ...live.raw.settings,
      ...(await readSettings(ctx, live.scopeId, missingKeys(live.raw, spec))),
    };
    for (const key of keys) {
      if (!(key in spec.settings)) continue;
      await ctx.client.request(
        "PATCH",
        `/zones/${live.scopeId}/settings/${encodeURIComponent(key)}`,
        { body: { value: deepMerge(current[key], spec.settings[key]) } },
      );
    }
    ctx.inventory.invalidate(`settings:${live.scopeId}:`);
    return { live: await load(ctx, live.raw.zone, Object.keys(spec.settings)) };
  },

  async delete() {
    // Zone settings cannot be deleted; pruning only releases ownership.
  },
});
