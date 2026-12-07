import type { ResourceInput } from "../handler.ts";
import { hashJson } from "../json.ts";
import { resourceKey } from "../manifest.ts";
import type { OperationPhase, OwnershipRecord, ResourceResult } from "../status.ts";
import { errorMessage, mapLimit } from "../util.ts";
import type { Comparison } from "./compare.ts";
import type { SyncPlan, SyncStep } from "./plan.ts";

export interface SyncSink {
  putRecord(record: OwnershipRecord): Promise<void>;
  deleteRecord(app: string, kind: string, name: string): Promise<void>;
  event?(event: {
    type: "Normal" | "Warning";
    reason: string;
    message: string;
    kind?: string;
    name?: string;
  }): Promise<void> | void;
}

export interface ExecuteParams<TCtx> {
  comparison: Comparison<TCtx>;
  plan: SyncPlan<TCtx>;
  ctx: TCtx;
  sink: SyncSink;
  clock?: () => Date;
  concurrency?: number;
  signal?: AbortSignal;
}

export interface ExecuteResult {
  phase: OperationPhase;
  message: string;
  resources: ResourceResult[];
}

const pastTense: Record<string, string> = {
  create: "ResourceCreated",
  update: "ResourceUpdated",
  adopt: "ResourceAdopted",
  recreate: "ResourceRecreated",
  delete: "ResourceDeleted",
  orphan: "ResourceOrphaned",
};

/** Applies a sync plan level by level. Failures skip dependents but not unrelated resources. */
export async function executeSync<TCtx>(params: ExecuteParams<TCtx>): Promise<ExecuteResult> {
  const { comparison, plan, sink } = params;
  const clock = params.clock ?? (() => new Date());
  const concurrency = params.concurrency ?? 4;
  const appName = comparison.app.metadata.name;
  const failed = new Set<string>();
  const results: ResourceResult[] = [...plan.skipped];

  const runStep = async (step: SyncStep<TCtx>): Promise<ResourceResult> => {
    const { resource } = step;
    const key = resourceKey(resource.ref.kind, resource.ref.name);
    const base = { ...resource.ref, action: step.action, syncWave: resource.status.syncWave };
    if (params.signal?.aborted) return { ...base, status: "Skipped", message: "operation aborted" };
    const blocker = step.dependsOn.find((d) => failed.has(d));
    if (blocker) {
      failed.add(key);
      return { ...base, status: "Skipped", message: `dependency ${blocker} failed` };
    }
    try {
      const externalId = await applyStep(step, params, appName, clock);
      await sink.event?.({
        type: "Normal",
        reason: pastTense[step.action] ?? "ResourceSynced",
        message: `${step.action} ${key}${externalId ? ` (${externalId})` : ""}`,
        ...resource.ref,
      });
      const status = step.action === "delete" || step.action === "orphan" ? "Pruned" : "Succeeded";
      return { ...base, status, externalId };
    } catch (error) {
      failed.add(key);
      const message = errorMessage(error);
      await sink.event?.({
        type: "Warning",
        reason: "SyncFailed",
        message: `${step.action} ${key}: ${message}`,
        ...resource.ref,
      });
      return { ...base, status: "Failed", message };
    }
  };

  for (const level of [...plan.apply, ...plan.prune]) {
    results.push(...(await mapLimit(level, concurrency, runStep)));
  }

  const failures = results.filter((r) => r.status === "Failed");
  const applied = results.filter((r) => r.status === "Succeeded" || r.status === "Pruned");
  if (failures.length > 0) {
    return {
      phase: "Failed",
      message: `${failures.length} resource(s) failed: ${failures.map((f) => `${f.kind}/${f.name}`).join(", ")}`,
      resources: results,
    };
  }
  return {
    phase: "Succeeded",
    message:
      applied.length === 0
        ? "nothing to sync"
        : `successfully synced ${applied.length} resource(s)`,
    resources: results,
  };
}

async function applyStep<TCtx>(
  step: SyncStep<TCtx>,
  params: ExecuteParams<TCtx>,
  appName: string,
  clock: () => Date,
): Promise<string | undefined> {
  const { comparison, ctx, sink } = params;
  const { resource } = step;
  const { handler, record, live } = resource;

  if (step.action === "orphan") {
    if (record) await sink.deleteRecord(appName, record.kind, record.name);
    return record?.externalId;
  }
  if (step.action === "delete") {
    if (!record) return undefined;
    if (handler && live) await handler.delete(record, ctx, live);
    await sink.deleteRecord(appName, record.kind, record.name);
    comparison.refs.delete(record.kind, record.name);
    return record.externalId;
  }

  const desired = resource.desired;
  if (!handler || !desired) throw new Error("no desired state for resource");
  const input: ResourceInput<unknown, TCtx> = {
    app: comparison.app,
    manifest: desired.manifest,
    spec: desired.spec,
    ctx,
    refs: comparison.refs,
    record,
  };

  let result;
  if (step.action === "create" || !live) {
    result = await handler.create(input);
  } else if (step.action === "adopt") {
    result = { live };
  } else {
    result = await handler.update(live, input, resource.changes);
  }
  comparison.refs.set(resource.ref.kind, resource.ref.name, result.live.externalId);

  // Hash the desired state again now that references are resolved.
  const resolvedDesired = await handler.desired(input);
  const keepAttributes =
    record && record.externalId === result.live.externalId ? record.attributes : {};
  await sink.putRecord({
    app: appName,
    kind: resource.ref.kind,
    name: resource.ref.name,
    externalId: result.live.externalId,
    scopeId: result.live.scopeId,
    deletionPolicy: desired.manifest.metadata.deletionPolicy ?? "Delete",
    appliedHash: await hashJson(resolvedDesired),
    attributes: { ...keepAttributes, ...result.attributes },
    updatedAt: clock().toISOString(),
  });
  return result.live.externalId;
}
