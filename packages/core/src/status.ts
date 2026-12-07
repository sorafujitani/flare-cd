import type { Json } from "./json.ts";
import type { DeletionPolicy } from "./manifest.ts";

export type SyncStatusCode = "Synced" | "OutOfSync" | "Unknown";
export type HealthStatusCode =
  | "Healthy"
  | "Progressing"
  | "Degraded"
  | "Suspended"
  | "Missing"
  | "Unknown";
export type OperationPhase = "Running" | "Succeeded" | "Failed" | "Error";

/** Why a resource is OutOfSync (or why a comparison could not complete). */
export type ResourceReason =
  /** Declared in Git but absent in Cloudflare. */
  | "Missing"
  /** Present in both but the normalized state differs. */
  | "Modified"
  /** Exists in Cloudflare with matching identity but is not yet owned by this Application. */
  | "Unmanaged"
  /** Owned by this Application but no longer declared in Git. */
  | "RequiresPruning"
  /** Owned by another Application, or exists and adoption is disabled. */
  | "Conflict"
  /** The comparison failed for this resource. */
  | "Error";

export interface HealthStatus {
  status: HealthStatusCode;
  message?: string;
}

export interface FieldChange {
  /** RFC 6901 JSON pointer into the normalized state. */
  path: string;
  op: "add" | "remove" | "replace";
  /** Live value. */
  from?: Json;
  /** Desired value. */
  to?: Json;
}

export interface ResourceRef {
  kind: string;
  name: string;
}

export interface ResourceStatus extends ResourceRef {
  apiVersion: string;
  /** Human readable scope: zone name or `account`. */
  scope?: string;
  externalId?: string;
  status: SyncStatusCode;
  reason?: ResourceReason;
  health: HealthStatus;
  requiresPruning?: boolean;
  /** Pruning was requested but the resource is retained (deletionPolicy, prune disabled or not deletable). */
  willOrphan?: boolean;
  desired?: Json;
  live?: Json;
  diff?: FieldChange[];
  dependsOn?: ResourceRef[];
  syncWave?: number;
  message?: string;
  sourceFile?: string;
}

export type ConditionType =
  | "ComparisonError"
  | "InvalidSpecError"
  | "OwnershipConflict"
  | "SyncError"
  | "PruneSkipped"
  | "SharedResourceWarning";

export interface Condition {
  type: ConditionType;
  message: string;
  lastTransitionTime: string;
}

export interface Initiator {
  username?: string;
  automated?: boolean;
}

export type ResourceActionKind = "create" | "update" | "adopt" | "delete" | "orphan" | "recreate";

export interface ResourceResult extends ResourceRef {
  action: ResourceActionKind;
  status: "Succeeded" | "Failed" | "Skipped" | "Pruned" | "Planned";
  message?: string;
  externalId?: string;
  syncWave?: number;
}

export interface SyncOptions {
  prune?: boolean;
  dryRun?: boolean;
  /** Restrict the operation to these resources. */
  resources?: ResourceRef[];
  /** Override the Application's targetRevision for this operation. */
  revision?: string;
}

export interface OperationState {
  id: string;
  phase: OperationPhase;
  message?: string;
  startedAt: string;
  finishedAt?: string;
  initiatedBy: Initiator;
  options: SyncOptions;
  revision?: string;
  resources: ResourceResult[];
}

export interface SyncStatusSummary {
  status: SyncStatusCode;
  revision?: string;
  comparedAt?: string;
}

export interface ResourceCounts {
  total: number;
  synced: number;
  outOfSync: number;
  requiresPruning: number;
  errors: number;
}

export interface AppStatus {
  sync: SyncStatusSummary;
  health: HealthStatus;
  conditions: Condition[];
  resources: ResourceStatus[];
  counts: ResourceCounts;
  operationState?: OperationState;
  /** Revision of the last successful sync. */
  lastSyncedRevision?: string;
  lastSyncedAt?: string;
  reconciledAt?: string;
  /** Consecutive automated sync failures for `lastAutoSyncRevision` (drives retry backoff). */
  autoSyncFailures?: number;
  lastAutoSyncAttemptAt?: string;
  lastAutoSyncRevision?: string;
  /** Why the last reconciliation did not trigger an automated sync. */
  autoSyncMessage?: string;
}

export interface HistoryEntry {
  id: string;
  app: string;
  revision?: string;
  phase: OperationPhase;
  startedAt: string;
  finishedAt?: string;
  initiatedBy: Initiator;
  dryRun: boolean;
  prune: boolean;
  message?: string;
  resources: ResourceResult[];
}

export interface AppEvent {
  id: string;
  app: string;
  at: string;
  type: "Normal" | "Warning";
  reason: string;
  message: string;
  kind?: string;
  name?: string;
}

/**
 * Persisted proof that an Application manages a Cloudflare object. Pruning only
 * ever touches objects that have an ownership record.
 */
export interface OwnershipRecord {
  app: string;
  kind: string;
  name: string;
  externalId: string;
  /** Zone or account id the object lives in. */
  scopeId: string;
  deletionPolicy: DeletionPolicy;
  /** Hash of the desired state that was last applied. */
  appliedHash?: string;
  /** Handler-specific bookkeeping (etags, content hashes, sub-resource ids...). */
  attributes: Record<string, Json>;
  updatedAt: string;
}

export function emptyCounts(): ResourceCounts {
  return { total: 0, synced: 0, outOfSync: 0, requiresPruning: 0, errors: 0 };
}

export function countResources(resources: readonly ResourceStatus[]): ResourceCounts {
  const counts = emptyCounts();
  for (const resource of resources) {
    counts.total++;
    if (resource.status === "Synced") counts.synced++;
    if (resource.status === "OutOfSync") counts.outOfSync++;
    if (resource.requiresPruning) counts.requiresPruning++;
    if (resource.reason === "Error" || resource.reason === "Conflict") counts.errors++;
  }
  return counts;
}

const healthSeverity: Record<HealthStatusCode, number> = {
  Healthy: 0,
  Suspended: 1,
  Progressing: 2,
  Unknown: 3,
  Missing: 4,
  Degraded: 5,
};

/** Application health is the worst health of its (non-pruned) resources. */
export function aggregateHealth(resources: readonly ResourceStatus[]): HealthStatus {
  let worst: HealthStatusCode = "Healthy";
  for (const resource of resources) {
    if (resource.requiresPruning) continue;
    if (healthSeverity[resource.health.status] > healthSeverity[worst]) {
      worst = resource.health.status;
    }
  }
  return { status: worst };
}
