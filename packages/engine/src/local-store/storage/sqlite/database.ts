import type { Database } from "bun:sqlite";
import { eq } from "drizzle-orm";
import { access, mkdir } from "node:fs/promises";
import { join } from "node:path";

import {
  openSqliteConnection,
  type SqliteConnection,
} from "../../../persistence/database/connection";
import { getMigrationInfo, readSqliteUserVersion } from "../../../persistence/database/migrator";
import { localStoreDatabaseDefinition } from "../../../persistence/definitions";
import {
  createLocalStoreRepository,
  type LocalStoreRepository,
} from "../../../persistence/repositories/local-store";
import { activePacks } from "../../../persistence/schemas/local-store";
import { SqliteStateError } from "../errors";
import { tryReadManifest } from "../manifest/manifest-store";
import { acquireMutationLock } from "../mutation-lock";

import { migrateDatabase } from "./migrations";

export const SQLITE_FILE_NAME = "store.sqlite";

export function sqlitePath(rootPath: string): string {
  return join(rootPath, SQLITE_FILE_NAME);
}

async function backfillActivePackMetadataFromManifest(
  rootPath: string,
  connection: SqliteConnection<typeof localStoreDatabaseDefinition.schema>,
): Promise<void> {
  const backup = await tryReadManifest(rootPath).catch(() => undefined);
  if (backup === undefined || backup.packs.length === 0) return;
  connection.orm.transaction(() => {
    for (const entry of backup.packs) {
      if (
        entry.description === undefined &&
        entry.appliesTo === undefined &&
        entry.updateSource === undefined
      ) {
        continue;
      }
      connection.orm
        .update(activePacks)
        .set({
          ...(entry.description === undefined ? {} : { description: entry.description }),
          ...(entry.appliesTo === undefined
            ? {}
            : { appliesToJson: JSON.stringify(entry.appliesTo) }),
          ...(entry.updateSource === undefined
            ? {}
            : { updateSourceJson: JSON.stringify(entry.updateSource) }),
        })
        .where(eq(activePacks.packName, entry.packName))
        .run();
    }
  });
}

/** Opens and migrates a writable LocalStore SQLite connection. */
export async function openStoreConnection(
  rootPath: string,
): Promise<SqliteConnection<typeof localStoreDatabaseDefinition.schema>> {
  let connection: SqliteConnection<typeof localStoreDatabaseDefinition.schema> | undefined;
  try {
    await mkdir(rootPath, { recursive: true });
    connection = openSqliteConnection(sqlitePath(rootPath), localStoreDatabaseDefinition.schema, {
      foreignKeys: true,
      synchronous: "FULL",
    });
    const beforeVersion = readSqliteUserVersion(connection.client);
    migrateDatabase(connection);
    const afterVersion = readSqliteUserVersion(connection.client);
    if (beforeVersion < afterVersion && afterVersion >= 2) {
      await backfillActivePackMetadataFromManifest(rootPath, connection);
    }
    return connection;
  } catch (error) {
    connection?.close();
    if (error instanceof SqliteStateError) throw error;
    throw new SqliteStateError("cannot open LocalStore database", error);
  }
}

/** Opens and migrates a LocalStore database; callers own the returned handle. */
export async function openStoreDatabase(rootPath: string): Promise<Database> {
  const connection = await openStoreConnection(rootPath);
  return connection.client;
}

/** Open a writable, migrated LocalStore repository for lifecycle mutations. */
export async function openLocalStoreRepository(rootPath: string): Promise<LocalStoreRepository> {
  return createLocalStoreRepository(await openStoreConnection(rootPath));
}

/**
 * Open an existing LocalStore repository in lock-free readonly mode.
 * Returns `undefined` when `store.sqlite` does not exist yet (fresh empty Store).
 * Serializes one-time migration upgrades under the mutation lock when needed.
 */
export async function openLocalStoreRepositoryReadonly(
  rootPath: string,
): Promise<LocalStoreRepository | undefined> {
  const path = sqlitePath(rootPath);
  try {
    await access(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return undefined;
    throw new SqliteStateError("cannot access LocalStore database", error);
  }

  let connection: SqliteConnection<typeof localStoreDatabaseDefinition.schema> | undefined;
  try {
    connection = openSqliteConnection(path, localStoreDatabaseDefinition.schema, {
      readonly: true,
    });
    const expected = getMigrationInfo(localStoreDatabaseDefinition.migrationsFolder).count;
    const version = readSqliteUserVersion(connection.client);
    if (version === expected) {
      return createLocalStoreRepository(connection);
    }
    if (version > expected) {
      throw new SqliteStateError(
        `SQLite schema version ${version} is newer than supported ${expected}`,
      );
    }
    // Existing pre-stamped or older DB: serialize the one-time Drizzle upgrade under the lock.
    connection.close();
    connection = undefined;
    const lock = await acquireMutationLock(rootPath);
    try {
      const upgraded = await openStoreConnection(rootPath);
      upgraded.close();
    } finally {
      await lock.release();
    }
    connection = openSqliteConnection(path, localStoreDatabaseDefinition.schema, {
      readonly: true,
    });
    return createLocalStoreRepository(connection);
  } catch (error) {
    connection?.close();
    if (error instanceof SqliteStateError) throw error;
    throw new SqliteStateError("cannot open LocalStore database", error);
  }
}
