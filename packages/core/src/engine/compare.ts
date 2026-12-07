import { resolveSyncOptions, type Application, type ResolvedSyncOptions } from "../application.ts";
import { diffJson, removePointers } from "../diff.ts";
import {
  RefTable,
  type AnyResourceHandler,
  type HandlerRegistry,
  type LiveObject,
  type ResourceInput,
} from "../handler.ts";
import { toJson, type Json } from "../json.ts";
import {
  findDuplicateManifests,
  formatZodError,
  resourceKey,
  type Manifest,
  type ManifestError,
} from "../manifest.ts";
import {
  aggregateHealth,
  countResources,
  type AppStatus,
  type Condition,
  type FieldChange,
  type HealthStatus,
  type OwnershipRecord,
  type ResourceRef,
  type ResourceStatus,
  type SyncStatusCode,
} from "../status.ts";
import { errorMessage, mapLimit } from "../util.ts";

export interface DesiredResource<TCtx> {
  ref: ResourceRef;
  manifest: Manifest;
  handler: AnyResourceHandler<TCtx>;
  spec: unknown;
}

export interface ResourceComparison<TCtx> {
  ref: ResourceRef;
  status: ResourceStatus;
  desired?: DesiredResource<TCtx>;
  handler?: AnyResourceHandler<TCtx>;
  live: LiveObject | null;
  record?: OwnershipRecord;
  desiredState?: Json;
  liveState?: Json;
  changes: FieldChange[];
  /** Records of this Application whose object is now claimed by a renamed manifest. */
  stale?: boolean;
}

export interface Comparison<TCtx> {
  app: Application;
  revision?: string;
  options: ResolvedSyncOptions;
  resources: ResourceComparison<TCtx>[];
  conditions: Condition[];
  refs: RefTable;
  /** False when some manifests could not be loaded: pruning would delete their resources. */
  pruneSafe: boolean;
  desiredCount: number;
  syncStatus: SyncStatusCode;
}

export interface CompareParams<TCtx> {
  app: Application;
  manifests: readonly Manifest[];
  manifestErrors?: readonly ManifestError[];
  revision?: string;
  registry: HandlerRegistry<TCtx>;
  ctx: TCtx;
  records: readonly OwnershipRecord[];
  /** Looks up the owner of an object across all Applications. */
  ownerOf(kind: string, externalId: string): Promise<OwnershipRecord | undefined>;
  clock?: () => Date;
  concurrency?: number;
}

function describeManifestError(error: ManifestError): string {
  const where = error.index === undefined ? error.file : `${error.file}#${error.index}`;
  const what = error.kind && error.name ? `${error.kind}/${error.name} ` : "";
  return `${what}(${where}): ${error.message}`;
}

/** Validates manifests against the registry and the Application destination. */
export function resolveDesired<TCtx>(
  app: Application,
  manifests: readonly Manifest[],
  registry: HandlerRegistry<TCtx>,
): { desired: DesiredResource<TCtx>[]; errors: ManifestError[] } {
  const errors: ManifestError[] = [...findDuplicateManifests(manifests)];
  const duplicates = new Set(errors.map((e) => resourceKey(e.kind ?? "", e.name ?? "")));
  const desired: DesiredResource<TCtx>[] = [];
  const allowedZones = app.spec.destination.zones?.map((z) => z.toLowerCase());

  for (const manifest of manifests) {
    const base = {
      file: manifest.origin.file,
      index: manifest.origin.index,
      kind: manifest.kind,
      name: manifest.metadata.name,
    };
    if (manifest.kind === "Application") continue;
    if (duplicates.has(resourceKey(manifest.kind, manifest.metadata.name))) continue;
    const handler = registry.get(manifest.kind);
    if (!handler) {
      errors.push({
        ...base,
        message: `unknown kind ${manifest.kind} (supported: ${registry.kinds().join(", ")})`,
      });
      continue;
    }
    if (manifest.apiVersion !== handler.apiVersion) {
      errors.push({
        ...base,
        message: `apiVersion must be ${handler.apiVersion}, got ${manifest.apiVersion}`,
      });
      continue;
    }
    const parsed = handler.schema.safeParse(manifest.spec);
    if (!parsed.success) {
      errors.push({ ...base, message: formatZodError(parsed.error) });
      continue;
    }
    const forbidden = (handler.zonesOf?.(parsed.data) ?? []).filter(
      (zone) => allowedZones && !allowedZones.includes(zone.toLowerCase()),
    );
    if (forbidden.length > 0) {
      errors.push({
        ...base,
        message: `zone(s) ${forbidden.join(", ")} not allowed by destination.zones`,
      });
      continue;
    }
    desired.push({
      ref: { kind: manifest.kind, name: manifest.metadata.name },
      manifest,
      handler,
      spec: parsed.data,
    });
  }
  return { desired, errors };
}

function ignoredPointers(app: Application, ref: ResourceRef): string[] {
  return app.spec.ignoreDifferences
    .filter((rule) => rule.kind === ref.kind && (rule.name === undefined || rule.name === ref.name))
    .flatMap((rule) => rule.jsonPointers);
}

/**
 * Observes live state for every desired and owned resource, normalizes both
 * sides and computes field-level differences. Never mutates Cloudflare.
 */
export async function compareApplication<TCtx>(
  params: CompareParams<TCtx>,
): Promise<Comparison<TCtx>> {
  const { app, registry, ctx } = params;
  const clock = params.clock ?? (() => new Date());
  const now = clock().toISOString();
  const options = resolveSyncOptions(app);
  const concurrency = params.concurrency ?? 8;
  const conditions: Condition[] = [];
  const refs = new RefTable();

  const { desired, errors } = resolveDesired(app, params.manifests, registry);
  const manifestErrors = [...(params.manifestErrors ?? []), ...errors];
  if (manifestErrors.length > 0) {
    conditions.push({
      type: "InvalidSpecError",
      message: manifestErrors.map(describeManifestError).join("\n"),
      lastTransitionTime: now,
    });
  }

  const recordsByKey = new Map(params.records.map((r) => [resourceKey(r.kind, r.name), r]));
  const desiredKeys = new Set(desired.map((d) => resourceKey(d.ref.kind, d.ref.name)));

  // Phase 1: locate live objects so references between resources can be resolved.
  interface Located {
    item: DesiredResource<TCtx>;
    record?: OwnershipRecord;
    live: LiveObject | null;
    conflict?: string;
    error?: string;
  }
  const located = await mapLimit(desired, concurrency, async (item): Promise<Located> => {
    const record = recordsByKey.get(resourceKey(item.ref.kind, item.ref.name));
    const input: ResourceInput<unknown, TCtx> = {
      app,
      manifest: item.manifest,
      spec: item.spec,
      ctx,
      refs,
      record,
    };
    try {
      if (record) {
        const live = await item.handler.get(record, ctx);
        if (live) return { item, record, live };
      }
      const live = await item.handler.find(input);
      if (!live) return { item, record, live: null };
      const owner = await params.ownerOf(item.ref.kind, live.externalId);
      if (owner && owner.app !== app.metadata.name && options.respectOwnership) {
        return {
          item,
          record,
          live,
          conflict: `already managed by Application ${owner.app} as ${owner.kind}/${owner.name}`,
        };
      }
      if (!owner && !record && !options.adoptExisting) {
        return { item, record, live, conflict: "object already exists and AdoptExisting=false" };
      }
      return { item, record, live };
    } catch (error) {
      return { item, record, live: null, error: errorMessage(error) };
    }
  });
  for (const entry of located) {
    if (entry.live && !entry.conflict)
      refs.set(entry.item.ref.kind, entry.item.ref.name, entry.live.externalId);
  }
  const claimed = new Set(
    located
      .filter((e) => e.live && !e.conflict)
      .map((e) => `${e.item.ref.kind}\u0000${e.live?.externalId}`),
  );

  // Phase 2: normalize and diff.
  const resources: ResourceComparison<TCtx>[] = await mapLimit(
    located,
    concurrency,
    async (entry) => {
      const { item, record, live } = entry;
      const handler = item.handler;
      const status: ResourceStatus = {
        apiVersion: handler.apiVersion,
        kind: item.ref.kind,
        name: item.ref.name,
        scope: handler.scopeOf?.(item.spec),
        externalId: live?.externalId ?? record?.externalId,
        status: "Unknown",
        health: { status: "Unknown" },
        dependsOn: handler.dependencies?.(item.spec),
        syncWave: item.manifest.metadata.syncWave ?? 0,
        sourceFile: item.manifest.origin.file,
      };
      const base: ResourceComparison<TCtx> = {
        ref: item.ref,
        status,
        desired: item,
        handler,
        live,
        record,
        changes: [],
      };
      if (entry.error) {
        status.reason = "Error";
        status.message = entry.error;
        return base;
      }
      const input: ResourceInput<unknown, TCtx> = {
        app,
        manifest: item.manifest,
        spec: item.spec,
        ctx,
        refs,
        record,
      };
      try {
        const ignore = ignoredPointers(app, item.ref);
        const desiredState = removePointers(toJson(await handler.desired(input)), ignore);
        status.desired = desiredState;
        base.desiredState = desiredState;
        if (!live) {
          status.status = "OutOfSync";
          status.reason = "Missing";
          status.health = { status: "Missing" };
          return base;
        }
        const liveState = removePointers(toJson(await handler.observe(live, input)), ignore);
        const changes = diffJson(desiredState, liveState);
        status.live = liveState;
        status.diff = changes;
        status.health =
          handler.health?.(live, input) ?? ({ status: "Healthy" } satisfies HealthStatus);
        Object.assign(base, { liveState, changes });
        if (entry.conflict) {
          status.status = "OutOfSync";
          status.reason = "Conflict";
          status.message = entry.conflict;
        } else if (!record || record.externalId !== live.externalId) {
          status.status = "OutOfSync";
          status.reason = "Unmanaged";
          status.message =
            changes.length > 0
              ? "existing object will be adopted and updated"
              : "existing object will be adopted";
        } else if (changes.length > 0) {
          status.status = "OutOfSync";
          status.reason = "Modified";
        } else {
          status.status = "Synced";
        }
      } catch (error) {
        status.reason = "Error";
        status.message = errorMessage(error);
      }
      return base;
    },
  );

  // Phase 3: owned objects that are no longer declared.
  const orphans = params.records.filter((r) => !desiredKeys.has(resourceKey(r.kind, r.name)));
  const pruneCandidates = await mapLimit(
    orphans,
    concurrency,
    async (record): Promise<ResourceComparison<TCtx> | null> => {
      const ref = { kind: record.kind, name: record.name };
      const handler = registry.get(record.kind);
      const status: ResourceStatus = {
        apiVersion: handler?.apiVersion ?? "unknown",
        ...ref,
        externalId: record.externalId,
        status: "OutOfSync",
        reason: "RequiresPruning",
        requiresPruning: true,
        health: { status: "Unknown" },
        willOrphan: record.deletionPolicy === "Orphan" || handler?.deletable === false,
      };
      const base: ResourceComparison<TCtx> = {
        ref,
        status,
        handler,
        live: null,
        record,
        changes: [],
      };
      if (claimed.has(`${record.kind}\u0000${record.externalId}`)) {
        // The object was renamed in Git and is now claimed by another manifest.
        return { ...base, stale: true };
      }
      if (!handler) {
        status.reason = "Error";
        status.message = `no handler registered for kind ${record.kind}`;
        return base;
      }
      try {
        const live = await handler.get(record, ctx);
        if (!live) return { ...base, stale: true };
        status.health = { status: "Healthy" };
        return { ...base, live };
      } catch (error) {
        status.reason = "Error";
        status.message = errorMessage(error);
        return base;
      }
    },
  );
  for (const candidate of pruneCandidates) if (candidate) resources.push(candidate);

  const visible = resources.filter((r) => !r.stale).map((r) => r.status);
  const resourceErrors = visible.filter((r) => r.reason === "Error");
  if (resourceErrors.length > 0) {
    conditions.push({
      type: "ComparisonError",
      message: resourceErrors
        .map((r) => `${r.kind}/${r.name}: ${r.message ?? "unknown error"}`)
        .join("\n"),
      lastTransitionTime: now,
    });
  }
  const conflicts = visible.filter((r) => r.reason === "Conflict");
  if (conflicts.length > 0) {
    conditions.push({
      type: "OwnershipConflict",
      message: conflicts.map((r) => `${r.kind}/${r.name}: ${r.message ?? "conflict"}`).join("\n"),
      lastTransitionTime: now,
    });
  }

  const pruneSafe = manifestErrors.length === 0;
  let syncStatus: SyncStatusCode = "Synced";
  if (!pruneSafe) syncStatus = "Unknown";
  else if (visible.some((r) => r.status !== "Synced")) syncStatus = "OutOfSync";

  return {
    app,
    revision: params.revision,
    options,
    resources,
    conditions,
    refs,
    pruneSafe,
    desiredCount: desired.length,
    syncStatus,
  };
}

/** Projects a comparison into the persisted Application status. */
export function comparisonToStatus<TCtx>(
  comparison: Comparison<TCtx>,
  previous: AppStatus | undefined,
  now: string,
): AppStatus {
  const resources = comparison.resources.filter((r) => !r.stale).map((r) => r.status);
  return {
    ...previous,
    sync: { status: comparison.syncStatus, revision: comparison.revision, comparedAt: now },
    health: aggregateHealth(resources),
    conditions: comparison.conditions,
    resources,
    counts: countResources(resources),
    reconciledAt: now,
  };
}
