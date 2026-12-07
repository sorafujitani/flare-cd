import { parseDuration, type AppStatus, type Application, type Comparison } from "@flare-cd/core";

export type AutoSyncDecision =
  | { sync: true; prune: boolean; reason: "NewRevision" | "SelfHeal" | "Retry" }
  | { sync: false; message?: string };

export interface AutoSyncPolicyOptions {
  now: Date;
  /** Minimum delay between self-heal attempts for the same revision. */
  selfHealBackoffMs: number;
}

const defaultRetry = { limit: 5, backoff: { duration: "5s", factor: 2, maxDuration: "3m" } };

/** Delay before retry number `attempt` (1-based) after a failed automated sync. */
export function retryDelayMs(app: Application, attempt: number): number {
  const retry = app.spec.syncPolicy.retry ?? defaultRetry;
  const base = parseDuration(retry.backoff.duration);
  const max = parseDuration(retry.backoff.maxDuration);
  return Math.min(max, base * retry.backoff.factor ** Math.max(0, attempt - 1));
}

/**
 * Argo CD style automated sync policy:
 * - a new Git revision is synced automatically,
 * - drift on an already-synced revision is only corrected with `selfHeal`,
 * - failed automated syncs back off exponentially up to `retry.limit` per revision,
 * - an empty render never prunes everything unless `allowEmpty` is set.
 */
export function decideAutoSync<TCtx>(
  app: Application,
  status: AppStatus | undefined,
  comparison: Comparison<TCtx>,
  options: AutoSyncPolicyOptions,
): AutoSyncDecision {
  const automated = app.spec.syncPolicy.automated;
  if (!automated) return { sync: false };
  if (comparison.syncStatus !== "OutOfSync") return { sync: false };
  if (
    comparison.conditions.some((c) => c.type === "InvalidSpecError" || c.type === "ComparisonError")
  ) {
    return { sync: false, message: "automated sync skipped: comparison has errors" };
  }
  if (comparison.desiredCount === 0 && !automated.allowEmpty) {
    return {
      sync: false,
      message: "automated sync skipped: source renders no resources and allowEmpty is false",
    };
  }

  const actionable = comparison.resources.some((r) => {
    if (r.stale || r.status.status !== "OutOfSync") return false;
    if (r.status.reason === "Conflict" || r.status.reason === "Error") return false;
    if (r.status.requiresPruning) return automated.prune;
    return true;
  });
  if (!actionable) {
    return { sync: false, message: "only pruning is pending and automated prune is disabled" };
  }

  const revision = comparison.revision;
  const now = options.now.getTime();
  const lastAttempt = status?.lastAutoSyncAttemptAt ? Date.parse(status.lastAutoSyncAttemptAt) : 0;
  const failures = status?.lastAutoSyncRevision === revision ? (status?.autoSyncFailures ?? 0) : 0;

  if (failures > 0) {
    const limit = (app.spec.syncPolicy.retry ?? defaultRetry).limit;
    if (failures > limit) {
      return {
        sync: false,
        message: `automated sync failed ${failures} times for ${revision}; waiting for a new revision or a manual sync`,
      };
    }
    if (now - lastAttempt < retryDelayMs(app, failures))
      return { sync: false, message: "waiting for retry backoff" };
    return { sync: true, prune: automated.prune, reason: "Retry" };
  }

  if (status?.lastSyncedRevision !== revision)
    return { sync: true, prune: automated.prune, reason: "NewRevision" };
  if (!automated.selfHeal)
    return { sync: false, message: "live state drifted; selfHeal is disabled" };
  if (now - lastAttempt < options.selfHealBackoffMs)
    return { sync: false, message: "waiting for self-heal backoff" };
  return { sync: true, prune: automated.prune, reason: "SelfHeal" };
}
