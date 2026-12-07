import { resourceKey } from "../manifest.ts";
import type { ResourceActionKind, ResourceRef, ResourceResult } from "../status.ts";
import type { Comparison, ResourceComparison } from "./compare.ts";

export interface SyncStep<TCtx> {
  action: ResourceActionKind;
  resource: ResourceComparison<TCtx>;
  /** Execution level; steps in the same level run concurrently. */
  level: number;
  dependsOn: string[];
}

export interface SyncPlan<TCtx> {
  /** Creates, updates and adoptions ordered by level. */
  apply: SyncStep<TCtx>[][];
  /** Deletes and orphans, executed after `apply`, ordered by level. */
  prune: SyncStep<TCtx>[][];
  /** Resources that will not be touched, with the reason. */
  skipped: ResourceResult[];
}

export interface PlanOptions {
  prune: boolean;
  resources?: readonly ResourceRef[];
}

function sortSteps<TCtx>(steps: SyncStep<TCtx>[]): SyncStep<TCtx>[] {
  return steps.sort((a, b) => {
    const order = (a.resource.handler?.order ?? 0) - (b.resource.handler?.order ?? 0);
    if (order !== 0) return order;
    const ka = resourceKey(a.resource.ref.kind, a.resource.ref.name);
    const kb = resourceKey(b.resource.ref.kind, b.resource.ref.name);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
}

/**
 * Orders steps by sync wave, then by declared dependencies inside a wave
 * (Kahn's algorithm producing parallelisable levels). Cycles are reported as
 * skipped resources instead of throwing so the rest of the plan still runs.
 */
function layer<TCtx>(steps: SyncStep<TCtx>[], skipped: ResourceResult[]): SyncStep<TCtx>[][] {
  const byWave = new Map<number, SyncStep<TCtx>[]>();
  for (const step of steps) {
    const wave = step.resource.status.syncWave ?? 0;
    byWave.set(wave, [...(byWave.get(wave) ?? []), step]);
  }
  const levels: SyncStep<TCtx>[][] = [];
  for (const wave of [...byWave.keys()].sort((a, b) => a - b)) {
    let pending = byWave.get(wave) ?? [];
    const inWave = new Set(
      pending.map((s) => resourceKey(s.resource.ref.kind, s.resource.ref.name)),
    );
    const done = new Set<string>();
    while (pending.length > 0) {
      const ready = pending.filter((s) => s.dependsOn.every((d) => !inWave.has(d) || done.has(d)));
      if (ready.length === 0) {
        for (const step of pending) {
          skipped.push({
            ...step.resource.ref,
            action: step.action,
            status: "Skipped",
            message: `dependency cycle involving ${step.dependsOn.join(", ")}`,
          });
        }
        break;
      }
      const level = levels.length;
      for (const step of ready) step.level = level;
      levels.push(sortSteps(ready));
      for (const step of ready)
        done.add(resourceKey(step.resource.ref.kind, step.resource.ref.name));
      pending = pending.filter((s) => !ready.includes(s));
    }
  }
  return levels;
}

export function planSync<TCtx>(comparison: Comparison<TCtx>, options: PlanOptions): SyncPlan<TCtx> {
  const selected = options.resources
    ? new Set(options.resources.map((r) => resourceKey(r.kind, r.name)))
    : undefined;
  const isSelected = (ref: ResourceRef) =>
    !selected || selected.has(resourceKey(ref.kind, ref.name));
  const reapplyAll = !comparison.options.applyOutOfSyncOnly;
  const applySteps: SyncStep<TCtx>[] = [];
  const pruneSteps: SyncStep<TCtx>[] = [];
  const skipped: ResourceResult[] = [];

  for (const resource of comparison.resources) {
    const { status, ref } = resource;
    if (!isSelected(ref)) continue;
    const step = (action: ResourceActionKind): SyncStep<TCtx> => ({
      action,
      resource,
      level: 0,
      dependsOn: (status.dependsOn ?? []).map((d) => resourceKey(d.kind, d.name)),
    });

    if (resource.stale) {
      pruneSteps.push(step("orphan"));
      continue;
    }
    if (status.reason === "Error" || status.reason === "Conflict") {
      skipped.push({
        ...ref,
        action: "update",
        status: "Skipped",
        message: status.message ?? status.reason,
      });
      continue;
    }
    if (status.requiresPruning) {
      if (!comparison.pruneSafe) {
        skipped.push({
          ...ref,
          action: "delete",
          status: "Skipped",
          message: "manifests failed to load; pruning is unsafe",
        });
      } else if (!options.prune) {
        skipped.push({
          ...ref,
          action: "delete",
          status: "Skipped",
          message: "pruning is disabled",
        });
      } else {
        pruneSteps.push(step(status.willOrphan ? "orphan" : "delete"));
      }
      continue;
    }
    switch (status.reason) {
      case "Missing":
        applySteps.push(step("create"));
        break;
      case "Unmanaged":
        applySteps.push(step(resource.changes.length > 0 ? "update" : "adopt"));
        break;
      case "Modified":
        applySteps.push(step("update"));
        break;
      default:
        if (reapplyAll) applySteps.push(step("update"));
    }
  }

  const apply = layer(applySteps, skipped);
  // Delete dependents before their dependencies: reverse the default order.
  const prune = [...pruneSteps]
    .sort((a, b) => (b.resource.handler?.order ?? 0) - (a.resource.handler?.order ?? 0))
    .reduce<SyncStep<TCtx>[][]>((levels, step) => {
      const last = levels.at(-1);
      const order = step.resource.handler?.order ?? 0;
      if (last && (last[0]?.resource.handler?.order ?? 0) === order) last.push(step);
      else levels.push([step]);
      return levels;
    }, []);
  return { apply, prune, skipped };
}

export function planToResults<TCtx>(plan: SyncPlan<TCtx>): ResourceResult[] {
  const planned = [...plan.apply.flat(), ...plan.prune.flat()].map((step): ResourceResult => ({
    ...step.resource.ref,
    action: step.action,
    status: "Planned",
    externalId: step.resource.status.externalId,
    syncWave: step.resource.status.syncWave,
  }));
  return [...planned, ...plan.skipped];
}
