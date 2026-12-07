import type {
  AppEvent,
  AppStatus,
  Application,
  HistoryEntry,
  OwnershipRecord,
} from "@flare-cd/core";
import { defaultRetention, type RetentionOptions, type StateStore } from "./types.ts";

const clone = <T>(value: T): T => structuredClone(value);

/** Non-durable store for tests, demos and single-shot CLI runs. */
export class MemoryStore implements StateStore {
  readonly #apps = new Map<string, Application>();
  readonly #status = new Map<string, AppStatus>();
  readonly #owned = new Map<string, OwnershipRecord>();
  readonly #history = new Map<string, HistoryEntry[]>();
  readonly #events = new Map<string, AppEvent[]>();
  readonly #retention: Required<RetentionOptions>;

  constructor(retention: RetentionOptions = {}) {
    this.#retention = { ...defaultRetention, ...retention };
  }

  listApplications(): Promise<Application[]> {
    return Promise.resolve(
      [...this.#apps.values()]
        .map(clone)
        .sort((a, b) => a.metadata.name.localeCompare(b.metadata.name)),
    );
  }
  getApplication(name: string): Promise<Application | undefined> {
    const app = this.#apps.get(name);
    return Promise.resolve(app ? clone(app) : undefined);
  }
  putApplication(app: Application): Promise<void> {
    this.#apps.set(app.metadata.name, clone(app));
    return Promise.resolve();
  }
  deleteApplication(name: string): Promise<void> {
    this.#apps.delete(name);
    this.#status.delete(name);
    for (const [key, record] of this.#owned) if (record.app === name) this.#owned.delete(key);
    return Promise.resolve();
  }

  getStatus(app: string): Promise<AppStatus | undefined> {
    const status = this.#status.get(app);
    return Promise.resolve(status ? clone(status) : undefined);
  }
  putStatus(app: string, status: AppStatus): Promise<void> {
    this.#status.set(app, clone(status));
    return Promise.resolve();
  }

  listOwned(app: string): Promise<OwnershipRecord[]> {
    return Promise.resolve([...this.#owned.values()].filter((r) => r.app === app).map(clone));
  }
  findOwner(kind: string, externalId: string): Promise<OwnershipRecord | undefined> {
    const record = [...this.#owned.values()].find(
      (r) => r.kind === kind && r.externalId === externalId,
    );
    return Promise.resolve(record ? clone(record) : undefined);
  }
  putOwned(record: OwnershipRecord): Promise<void> {
    this.#owned.set(`${record.app}/${record.kind}/${record.name}`, clone(record));
    return Promise.resolve();
  }
  deleteOwned(app: string, kind: string, name: string): Promise<void> {
    this.#owned.delete(`${app}/${kind}/${name}`);
    return Promise.resolve();
  }

  appendHistory(entry: HistoryEntry): Promise<void> {
    const list = [
      clone(entry),
      ...(this.#history.get(entry.app) ?? []).filter((e) => e.id !== entry.id),
    ];
    this.#history.set(entry.app, list.slice(0, this.#retention.historyPerApp));
    return Promise.resolve();
  }
  listHistory(app: string, limit = 20): Promise<HistoryEntry[]> {
    return Promise.resolve((this.#history.get(app) ?? []).slice(0, limit).map(clone));
  }

  appendEvent(event: AppEvent): Promise<void> {
    const list = [clone(event), ...(this.#events.get(event.app) ?? [])];
    this.#events.set(event.app, list.slice(0, this.#retention.eventsPerApp));
    return Promise.resolve();
  }
  listEvents(app: string, limit = 100): Promise<AppEvent[]> {
    return Promise.resolve((this.#events.get(app) ?? []).slice(0, limit).map(clone));
  }
}
