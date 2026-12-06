import type { Database } from "bun:sqlite";

import {
  createSqliteConnection,
  type SqliteConnection,
} from "../../../persistence/database/connection";
import { migrateSqlite } from "../../../persistence/database/migrator";
import { localStoreDatabaseDefinition } from "../../../persistence/definitions";

import { SqliteStateError } from "../errors";

export const LOCAL_STORE_SCHEMA_VERSION = 1;

/** Apply checked-in Drizzle migrations to a LocalStore SQLite connection. */
export function migrateDatabase(
  target: Database | SqliteConnection<typeof localStoreDatabaseDefinition.schema>,
): void {
  try {
    const connection =
      "orm" in target
        ? target
        : createSqliteConnection(target, localStoreDatabaseDefinition.schema);
    connection.client.exec("PRAGMA foreign_keys = ON");
    migrateSqlite(connection, localStoreDatabaseDefinition, { rejectUnknownApplied: true });
  } catch (error) {
    if (error instanceof SqliteStateError) throw error;
    const detail = error instanceof Error && error.message ? `: ${error.message}` : "";
    throw new SqliteStateError(`SQLite migration failed${detail}`, error);
  }
}
