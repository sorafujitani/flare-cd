import {
  projectOnto,
  sortCanonical,
  toJson,
  type Json,
  type JsonObject,
  type LiveObject,
} from "@flare-cd/core";
import * as z from "zod";
import type { CloudflareContext } from "../context.ts";
import { defineCloudflareHandler, deleteIgnoringNotFound, type CfInput } from "./common.ts";

const recordTypes = [
  "A",
  "AAAA",
  "CAA",
  "CERT",
  "CNAME",
  "DNSKEY",
  "DS",
  "HTTPS",
  "LOC",
  "MX",
  "NAPTR",
  "NS",
  "OPENPGPKEY",
  "PTR",
  "SMIMEA",
  "SRV",
  "SSHFP",
  "SVCB",
  "TLSA",
  "TXT",
  "URI",
] as const;

const proxiable = new Set(["A", "AAAA", "CNAME"]);
const hostnameContent = new Set(["CNAME", "NS", "MX", "PTR"]);
const withPriority = new Set(["MX", "URI"]);

export const DnsRecordSpecSchema = z
  .object({
    zone: z.string().min(1),
    type: z.enum(recordTypes),
    /** Relative name, `@` for the apex, or a FQDN. Defaults to metadata.name. */
    name: z.string().min(1).optional(),
    content: z.string().min(1).optional(),
    /** Structured data for SRV, CAA, LOC, ... records. */
    data: z.record(z.string(), z.unknown()).optional(),
    /**
     * 1 means automatic. Otherwise 60-86400 seconds (30 on Enterprise zones).
     * Proxied records always use automatic TTL.
     */
    ttl: z
      .number()
      .int()
      .max(86_400)
      .refine((ttl) => ttl === 1 || ttl >= 30, "ttl must be 1 (automatic) or at least 30")
      .default(1),
    proxied: z.boolean().optional(),
    priority: z.number().int().min(0).max(65_535).optional(),
    comment: z.string().max(500).optional(),
    tags: z.array(z.string()).optional(),
  })
  .refine((spec) => (spec.content === undefined) !== (spec.data === undefined), {
    message: "exactly one of content or data must be set",
  })
  .refine((spec) => !spec.proxied || proxiable.has(spec.type), {
    message: "only A, AAAA and CNAME records can be proxied",
  });
export type DnsRecordSpec = z.infer<typeof DnsRecordSpecSchema>;

export interface DnsRecordLive {
  id: string;
  type: string;
  name: string;
  content?: string;
  data?: Record<string, unknown>;
  ttl: number;
  proxied?: boolean;
  priority?: number;
  comment?: string | null;
  tags?: string[];
}

export function recordFqdn(name: string, zone: string): string {
  const z = zone.toLowerCase().replace(/\.$/, "");
  const n = name.toLowerCase().replace(/\.$/, "");
  if (n === "@" || n === z) return z;
  if (n.endsWith(`.${z}`)) return n;
  return `${n}.${z}`;
}

function normalizeContent(type: string, content: string | undefined): string | null {
  if (content === undefined) return null;
  let value = content.trim();
  if (hostnameContent.has(type)) value = value.toLowerCase().replace(/\.$/, "");
  if (type === "AAAA") value = value.toLowerCase();
  if (type === "TXT" && /^".*"$/s.test(value) && !value.slice(1, -1).includes('"'))
    value = value.slice(1, -1);
  return value;
}

function fqdnOf(input: CfInput<DnsRecordSpec>): string {
  return recordFqdn(input.spec.name ?? input.manifest.metadata.name, input.spec.zone);
}

function listRecords(ctx: CloudflareContext, zoneId: string): Promise<DnsRecordLive[]> {
  // Offset pagination; the documented per_page maximum is far above 500.
  return ctx.inventory.get(`dns:${zoneId}`, () =>
    ctx.client.list<DnsRecordLive>(`/zones/${zoneId}/dns_records`, { perPage: 500 }),
  );
}

function toLive(raw: DnsRecordLive, zoneId: string, zoneName?: string): LiveObject<DnsRecordLive> {
  return { externalId: raw.id, scopeId: zoneId, scopeName: zoneName, raw };
}

function requestBody(input: CfInput<DnsRecordSpec>, live?: DnsRecordLive): Record<string, unknown> {
  const { spec } = input;
  const isProxied = proxiable.has(spec.type) && (spec.proxied ?? false);
  const body: Record<string, unknown> = {
    type: spec.type,
    name: fqdnOf(input),
    ttl: isProxied ? 1 : spec.ttl,
    comment: spec.comment ?? "",
  };
  if (spec.content !== undefined) body.content = spec.content;
  if (spec.data !== undefined) body.data = spec.data;
  if (proxiable.has(spec.type)) body.proxied = isProxied;
  if (spec.priority !== undefined) body.priority = spec.priority;
  // Tags require a paid plan; only send them when declared or when clearing existing ones.
  if (spec.tags !== undefined || (live?.tags?.length ?? 0) > 0) body.tags = spec.tags ?? [];
  return body;
}

export const dnsRecordHandler = defineCloudflareHandler<DnsRecordSpec, DnsRecordLive>({
  kind: "DNSRecord",
  description: "A DNS record in a zone",
  schema: DnsRecordSpecSchema,
  order: 40,
  deletable: true,
  zonesOf: (spec) => [spec.zone],
  scopeOf: (spec) => spec.zone,

  async get(record, ctx) {
    const raw = (await listRecords(ctx, record.scopeId)).find((r) => r.id === record.externalId);
    return raw ? toLive(raw, record.scopeId) : null;
  },

  async find(input) {
    const zone = await input.ctx.zones.byName(input.spec.zone);
    const fqdn = fqdnOf(input);
    const candidates = (await listRecords(input.ctx, zone.id)).filter(
      (r) => r.type === input.spec.type && r.name.toLowerCase() === fqdn,
    );
    const content = normalizeContent(input.spec.type, input.spec.content);
    const match =
      candidates.find((r) => content !== null && normalizeContent(r.type, r.content) === content) ??
      (input.spec.type === "CNAME" || candidates.length === 1 ? candidates[0] : undefined);
    return match ? toLive(match, zone.id, zone.name) : null;
  },

  desired(input) {
    const { spec } = input;
    const isProxied = proxiable.has(spec.type) && (spec.proxied ?? false);
    const state: JsonObject = {
      type: spec.type,
      name: fqdnOf(input),
      ttl: isProxied ? 1 : spec.ttl,
      comment: spec.comment ?? null,
      tags: [...(spec.tags ?? [])].sort(),
    };
    if (spec.content !== undefined) state.content = normalizeContent(spec.type, spec.content);
    if (spec.data !== undefined) state.data = toJson(spec.data);
    if (proxiable.has(spec.type)) state.proxied = isProxied;
    if (spec.priority !== undefined || withPriority.has(spec.type))
      state.priority = spec.priority ?? null;
    return state;
  },

  observe(live, input) {
    const { raw } = live;
    const { spec } = input;
    const state: JsonObject = {
      type: raw.type,
      name: raw.name.toLowerCase(),
      ttl: raw.ttl,
      comment: raw.comment ? raw.comment : null,
      tags: sortCanonical(raw.tags ?? []),
    };
    if (spec.content !== undefined) state.content = normalizeContent(raw.type, raw.content);
    if (spec.data !== undefined) state.data = projectOnto(raw.data ?? {}, spec.data);
    if (proxiable.has(raw.type)) state.proxied = raw.proxied ?? false;
    if (spec.priority !== undefined || withPriority.has(spec.type))
      state.priority = (raw.priority ?? null) as Json;
    return state;
  },

  async create(input) {
    const zone = await input.ctx.zones.byName(input.spec.zone);
    const raw = await input.ctx.client.request<DnsRecordLive>(
      "POST",
      `/zones/${zone.id}/dns_records`,
      {
        body: requestBody(input),
      },
    );
    input.ctx.inventory.invalidate(`dns:${zone.id}`);
    return { live: toLive(raw, zone.id, zone.name) };
  },

  async update(live, input) {
    const zone = await input.ctx.zones.byName(input.spec.zone);
    if (zone.id !== live.scopeId)
      throw new Error("DNS records cannot move between zones; rename metadata.name to replace it");
    // PATCH rather than PUT: PUT overwrites the whole record and would reset
    // fields flare-cd does not model (e.g. per-record `settings`).
    const raw = await input.ctx.client.request<DnsRecordLive>(
      "PATCH",
      `/zones/${live.scopeId}/dns_records/${live.externalId}`,
      { body: requestBody(input, live.raw) },
    );
    input.ctx.inventory.invalidate(`dns:${live.scopeId}`);
    return { live: toLive(raw, zone.id, zone.name) };
  },

  async delete(record, ctx) {
    await deleteIgnoringNotFound(() =>
      ctx.client.request("DELETE", `/zones/${record.scopeId}/dns_records/${record.externalId}`),
    );
    ctx.inventory.invalidate(`dns:${record.scopeId}`);
  },
});
