import type { Application } from "./application.ts";
import type {
  AppEvent,
  AppStatus,
  FieldChange,
  HistoryEntry,
  OperationState,
  ResourceReason,
  SyncOptions,
  SyncStatusCode,
} from "./status.ts";

/** Wire types shared by the REST API, the CLI and the web UI. */

export interface ApplicationView {
  application: Application;
  status?: AppStatus;
}

export interface ResourceDiffView {
  kind: string;
  name: string;
  scope?: string;
  status: SyncStatusCode;
  reason?: ResourceReason;
  requiresPruning?: boolean;
  changes: FieldChange[];
  /** Unified YAML diff (live → desired). Empty when in sync. */
  unified: string;
}

export interface DiffView {
  app: string;
  revision?: string;
  comparedAt?: string;
  resources: ResourceDiffView[];
}

export interface SyncRequest extends SyncOptions {}

export interface SyncResponse {
  operation: OperationState;
}

export interface PatchSyncPolicyRequest {
  automated?: { prune?: boolean; selfHeal?: boolean; allowEmpty?: boolean } | null;
  syncOptions?: string[];
}

export interface PushNotification {
  repoURL: string;
  /** `refs/heads/main`, `main`, a tag, ... */
  ref?: string;
  revision?: string;
}

export interface HistoryView {
  app: string;
  entries: HistoryEntry[];
}

export interface EventsView {
  app: string;
  events: AppEvent[];
}

export interface WhoAmI {
  name: string;
  role: Role;
}

export type Role = "readonly" | "operator" | "admin";

export interface ApiErrorBody {
  error: string;
  message: string;
}
