import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SqlStore, type SqlDriver, type SqlRow } from "../sql.ts";
import type { RetentionOptions } from "../types.ts";

/** `node:sqlite` driver (Node.js 22.13+). */
export function nodeSqliteDriver(path: string): SqlDriver & { close(): void } {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA busy_timeout = 5000");
  return {
    exec: (sql, params = []) => {
      db.prepare(sql).run(...params);
    },
    // SAFETY: the store never writes blobs, so columns are strings, numbers or null.
    query: (sql, params = []) => db.prepare(sql).all(...params) as SqlRow[],
    close: () => db.close(),
  };
}

/** Opens (and migrates) a SQLite-backed store at `path` (`:memory:` for ephemeral). */
export async function openSqliteStore(
  path: string,
  retention?: RetentionOptions,
): Promise<SqlStore & { close(): Promise<void> }> {
  const driver = nodeSqliteDriver(path);
  const store = new SqlStore(driver, retention);
  await store.migrate();
  return Object.assign(store, {
    close: () => {
      driver.close();
      return Promise.resolve();
    },
  });
}
