import type {
  AppEvent,
  AppStatus,
  Application,
  HistoryEntry,
  OwnershipRecord,
} from "@flare-cd/core";
import { defaultRetention, type RetentionOptions, type StateStore } from "./types.ts";

export type SqlValue = string | number | null;
export type SqlRow = Record<string, SqlValue>;

/**
 * Minimal SQLite-flavoured driver. Implemented over `node:sqlite` and over
 * Durable Objects' `ctx.storage.sql`, so one store works on both runtimes.
 */
export interface SqlDriver {
  exec(sql: string, params?: readonly SqlValue[]): Promise<void> | void;
  query(sql: string, params?: readonly SqlValue[]): Promise<SqlRow[]> | SqlRow[];
}

/**
 * Append-only schema history: version N is `migrations[N - 1]`. Never edit or
 * reorder entries. Each statement is idempotent (`IF NOT EXISTS`) because the
 * Durable Objects SQL API does not allow explicit transactions, so a crash
 * between a statement and its version row must be safe to replay.
 */
const migrations: string[] = [
  `CREATE TABLE IF NOT EXISTS applications (
     name TEXT PRIMARY KEY,
     spec TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS app_status (
     name TEXT PRIMARY KEY,
     status TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS ownership (
     app TEXT NOT NULL,
     kind TEXT NOT NULL,
     name TEXT NOT NULL,
     external_id TEXT NOT NULL,
     record TEXT NOT NULL,
     PRIMARY KEY (app, kind, name)
   )`,
  `CREATE INDEX IF NOT EXISTS ownership_external ON ownership (kind, external_id)`,
  `CREATE TABLE IF NOT EXISTS history (
     id TEXT PRIMARY KEY,
     app TEXT NOT NULL,
     started_at TEXT NOT NULL,
     entry TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS history_app ON history (app, started_at)`,
  `CREATE TABLE IF NOT EXISTS events (
     seq INTEGER PRIMARY KEY AUTOINCREMENT,
     app TEXT NOT NULL,
     event TEXT NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS events_app ON events (app, seq)`,
];

function parse<T>(row: SqlRow | undefined, column: string): T | undefined {
  const value = row?.[column];
  if (typeof value !== "string") return undefined;
  try {
    // SAFETY: every JSON column is written by this class from the same type.
    return JSON.parse(value) as T;
  } catch {
    throw new Error(`corrupted JSON in column ${column}`);
  }
}

/** Like `parse`, for rows returned by a query (the JSON columns are NOT NULL). */
function parseRow<T>(row: SqlRow, column: string): T {
  const value = parse<T>(row, column);
  if (value === undefined) throw new Error(`missing JSON in column ${column}`);
  return value;
}

/** SQL-backed store (SQLite dialect). Call `migrate()` before first use. */
export class SqlStore implements StateStore {
  readonly #db: SqlDriver;
  readonly #retention: Required<RetentionOptions>;

  constructor(db: SqlDriver, retention: RetentionOptions = {}) {
    this.#db = db;
    this.#retention = { ...defaultRetention, ...retention };
  }

  /** Applies pending schema migrations; safe to call on every start. */
  async migrate(): Promise<void> {
    await this.#db.exec(
      `CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY)`,
    );
    const rows = await this.#db.query(`SELECT MAX(version) AS version FROM schema_migrations`);
    const current = Number(rows[0]?.version ?? 0);
    for (let version = current + 1; version <= migrations.length; version++) {
      const migration = migrations[version - 1];
      if (migration === undefined) break;
      await this.#db.exec(migration);
      await this.#db.exec(`INSERT INTO schema_migrations (version) VALUES (?)`, [version]);
    }
  }

  async listApplications(): Promise<Application[]> {
    const rows = await this.#db.query(`SELECT spec FROM applications ORDER BY name`);
    return rows.map((row) => parseRow<Application>(row, "spec"));
  }
  async getApplication(name: string): Promise<Application | undefined> {
    return parse<Application>(
      (await this.#db.query(`SELECT spec FROM applications WHERE name = ?`, [name]))[0],
      "spec",
    );
  }
  async putApplication(app: Application): Promise<void> {
    await this.#db.exec(
      `INSERT INTO applications (name, spec, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (name) DO UPDATE SET spec = excluded.spec, updated_at = excluded.updated_at`,
      [app.metadata.name, JSON.stringify(app), new Date().toISOString()],
    );
  }
  async deleteApplication(name: string): Promise<void> {
    await this.#db.exec(`DELETE FROM applications WHERE name = ?`, [name]);
    await this.#db.exec(`DELETE FROM app_status WHERE name = ?`, [name]);
    await this.#db.exec(`DELETE FROM ownership WHERE app = ?`, [name]);
  }

  async getStatus(app: string): Promise<AppStatus | undefined> {
    return parse<AppStatus>(
      (await this.#db.query(`SELECT status FROM app_status WHERE name = ?`, [app]))[0],
      "status",
    );
  }
  async putStatus(app: string, status: AppStatus): Promise<void> {
    await this.#db.exec(
      `INSERT INTO app_status (name, status) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET status = excluded.status`,
      [app, JSON.stringify(status)],
    );
  }

  async listOwned(app: string): Promise<OwnershipRecord[]> {
    const rows = await this.#db.query(
      `SELECT record FROM ownership WHERE app = ? ORDER BY kind, name`,
      [app],
    );
    return rows.map((row) => parseRow<OwnershipRecord>(row, "record"));
  }
  async findOwner(kind: string, externalId: string): Promise<OwnershipRecord | undefined> {
    const rows = await this.#db.query(
      `SELECT record FROM ownership WHERE kind = ? AND external_id = ? LIMIT 1`,
      [kind, externalId],
    );
    return parse<OwnershipRecord>(rows[0], "record");
  }
  async putOwned(record: OwnershipRecord): Promise<void> {
    await this.#db.exec(
      `INSERT INTO ownership (app, kind, name, external_id, record) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (app, kind, name) DO UPDATE SET external_id = excluded.external_id, record = excluded.record`,
      [record.app, record.kind, record.name, record.externalId, JSON.stringify(record)],
    );
  }
  async deleteOwned(app: string, kind: string, name: string): Promise<void> {
    await this.#db.exec(`DELETE FROM ownership WHERE app = ? AND kind = ? AND name = ?`, [
      app,
      kind,
      name,
    ]);
  }

  async appendHistory(entry: HistoryEntry): Promise<void> {
    await this.#db.exec(
      `INSERT INTO history (id, app, started_at, entry) VALUES (?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET entry = excluded.entry`,
      [entry.id, entry.app, entry.startedAt, JSON.stringify(entry)],
    );
    await this.#db.exec(
      `DELETE FROM history WHERE app = ? AND id NOT IN (SELECT id FROM history WHERE app = ? ORDER BY started_at DESC LIMIT ?)`,
      [entry.app, entry.app, this.#retention.historyPerApp],
    );
  }
  async listHistory(app: string, limit = 20): Promise<HistoryEntry[]> {
    const rows = await this.#db.query(
      `SELECT entry FROM history WHERE app = ? ORDER BY started_at DESC LIMIT ?`,
      [app, limit],
    );
    return rows.map((row) => parseRow<HistoryEntry>(row, "entry"));
  }

  async appendEvent(event: AppEvent): Promise<void> {
    await this.#db.exec(`INSERT INTO events (app, event) VALUES (?, ?)`, [
      event.app,
      JSON.stringify(event),
    ]);
    await this.#db.exec(
      `DELETE FROM events WHERE app = ? AND seq NOT IN (SELECT seq FROM events WHERE app = ? ORDER BY seq DESC LIMIT ?)`,
      [event.app, event.app, this.#retention.eventsPerApp],
    );
  }
  async listEvents(app: string, limit = 100): Promise<AppEvent[]> {
    const rows = await this.#db.query(
      `SELECT event FROM events WHERE app = ? ORDER BY seq DESC LIMIT ?`,
      [app, limit],
    );
    return rows.map((row) => parseRow<AppEvent>(row, "event"));
  }
}

/** Adapts a Durable Object `ctx.storage.sql` handle (structurally typed to avoid a Workers dependency). */
export function durableObjectSqlDriver(sql: {
  exec(query: string, ...bindings: SqlValue[]): { toArray(): Record<string, unknown>[] };
}): SqlDriver {
  return {
    exec: (query, params = []) => {
      sql.exec(query, ...params);
    },
    // SAFETY: SQLite only returns strings, numbers, null or blobs, and this store never writes blobs.
    query: (query, params = []) => sql.exec(query, ...params).toArray() as SqlRow[],
  };
}
