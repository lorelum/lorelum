import type { Database } from "bun:sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { readMigrationFiles } from "drizzle-orm/migrator";

import type { SqliteDatabaseDefinition } from "../definitions";

import type { SqliteConnection } from "./connection";

interface CachedMigrationInfo {
  readonly count: number;
  readonly hashes: ReadonlySet<string>;
}

const migrationInfoCache = new Map<string, CachedMigrationInfo>();

/** Read and cache Drizzle migration metadata once per folder per process. */
export function getMigrationInfo(migrationsFolder: string): CachedMigrationInfo {
  const cached = migrationInfoCache.get(migrationsFolder);
  if (cached !== undefined) return cached;
  const files = readMigrationFiles({ migrationsFolder });
  const info: CachedMigrationInfo = {
    count: files.length,
    hashes: new Set(files.map((file) => file.hash)),
  };
  migrationInfoCache.set(migrationsFolder, info);
  return info;
}

/** Read SQLite's built-in integer schema version stamp (0 for unstamped databases). */
export function readSqliteUserVersion(client: Database): number {
  // PRAGMA user_version is an O(1) header integer outside Drizzle's relational model.
  const row = client.query("PRAGMA user_version").get() as { user_version?: number } | null;
  return typeof row?.user_version === "number" ? row.user_version : 0;
}

/**
 * Apply checked-in Drizzle migrations, skipping disk reads when PRAGMA user_version
 * already matches the current migration count. Rejects unknown applied hashes.
 */
export function migrateSqlite<Schema extends Record<string, unknown>>(
  connection: SqliteConnection<Schema>,
  definition: SqliteDatabaseDefinition<Schema>,
  options: { readonly rejectUnknownApplied?: boolean } = {},
): void {
  const info = getMigrationInfo(definition.migrationsFolder);
  const currentVersion = readSqliteUserVersion(connection.client);
  if (currentVersion > info.count) {
    throw new Error(
      `SQLite schema version ${currentVersion} is newer than supported ${info.count}`,
    );
  }

  if (options.rejectUnknownApplied === true) {
    // Drizzle does not model __drizzle_migrations; check cached hashes on writable opens.
    const table = connection.client
      .query(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations'",
      )
      .get();
    if (table !== null && table !== undefined) {
      const rows = connection.client.query("SELECT hash FROM __drizzle_migrations").all() as {
        hash?: unknown;
      }[];
      for (const row of rows) {
        if (typeof row.hash !== "string" || !info.hashes.has(row.hash)) {
          throw new Error("SQLite migration history is unsupported");
        }
      }
    }
  }

  if (currentVersion === info.count && info.count > 0) return;

  migrate(connection.orm, { migrationsFolder: definition.migrationsFolder });
  // Stamp PRAGMA user_version so subsequent opens take the zero-I/O fast path.
  connection.client.exec(`PRAGMA user_version = ${info.count}`);
}
