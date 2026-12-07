import type {
  AppEvent,
  AppStatus,
  Application,
  HistoryEntry,
  OwnershipRecord,
} from "@flare-cd/core";

/**
 * Durable state of the controller. Git holds the desired state and Cloudflare
 * the live state; the store only keeps what neither of them can: Application
 * registrations, comparison status, ownership records and the audit trail.
 */
export interface StateStore {
  listApplications(): Promise<Application[]>;
  getApplication(name: string): Promise<Application | undefined>;
  putApplication(app: Application): Promise<void>;
  /** Removes the Application, its status and its ownership records (history is kept). */
  deleteApplication(name: string): Promise<void>;

  getStatus(app: string): Promise<AppStatus | undefined>;
  putStatus(app: string, status: AppStatus): Promise<void>;

  listOwned(app: string): Promise<OwnershipRecord[]>;
  /** Owner of a Cloudflare object across all Applications. */
  findOwner(kind: string, externalId: string): Promise<OwnershipRecord | undefined>;
  putOwned(record: OwnershipRecord): Promise<void>;
  deleteOwned(app: string, kind: string, name: string): Promise<void>;

  appendHistory(entry: HistoryEntry): Promise<void>;
  listHistory(app: string, limit?: number): Promise<HistoryEntry[]>;

  appendEvent(event: AppEvent): Promise<void>;
  listEvents(app: string, limit?: number): Promise<AppEvent[]>;

  close?(): Promise<void>;
}

/** Retention applied by stores on append. */
export interface RetentionOptions {
  historyPerApp?: number;
  eventsPerApp?: number;
}

export const defaultRetention: Required<RetentionOptions> = {
  historyPerApp: 50,
  eventsPerApp: 500,
};
