import { access, mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { Database } from "bun:sqlite";

import { diffEffectivePractices } from "../../model";
import { rebuildEffectivePracticesFromManifest } from "../artifacts/rebuild";
import {
  assertLegacyJournalsReplaceable,
  clearOperationJournal,
  createOperationJournalRecord,
  listOperationJournals,
  readOperationJournal,
  writeOperationJournal,
} from "../journal/operation-journal";
import {
  tryReadManifest,
  writeManifest,
  type InstalledPacksManifest,
} from "../manifest/manifest-store";
import { acquireMutationLock } from "../mutation-lock";
import { SqliteStateError, StoreRecoveryRequiredError } from "../errors";

import { sqlitePath } from "./database";
import { migrateDatabase } from "./migrations";
import { createSqliteConnection } from "../../../persistence/database/connection";
import { localStoreDatabaseDefinition } from "../../../persistence/definitions";
import { readLocalStoreSnapshot } from "./snapshot-reader";
import { writeDerivedState } from "./state-writer";

const DRIZZLE_MIGRATIONS_TABLE = "__drizzle_migrations";

function hasTable(database: Database, name: string): boolean {
  // SQLite's catalog is the only reliable way to distinguish a legacy file
  // from a Drizzle-managed LocalStore before attempting any migration.
  const row = database
    .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name);
  return row !== null && row !== undefined;
}

async function hasStoreDatabase(rootPath: string): Promise<boolean> {
  try {
    await access(sqlitePath(rootPath));
    return true;
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

/** A new SQLite file cannot decide a migration that already staged or published Packs. */
async function assertCanInitializeDatabase(rootPath: string): Promise<void> {
  await tryReadManifest(rootPath);
  for (const id of await listOperationJournals(rootPath)) {
    // eslint-disable-next-line no-await-in-loop -- recognize future formats before initialization
    const record = await readOperationJournal(rootPath, id);
    if (record.operationType === "migrate-layout") {
      throw new StoreRecoveryRequiredError(
        `${rootPath}: layout migration ${id} requires the original SQLite database; cannot initialize a replacement`,
      );
    }
  }
}

/** A manual LocalStore schema is legacy only when it has no Drizzle history. */
async function isLegacyStore(rootPath: string): Promise<boolean> {
  if (!(await hasStoreDatabase(rootPath))) {
    await assertCanInitializeDatabase(rootPath);
    return false;
  }
  let database: Database | undefined;
  try {
    database = new Database(sqlitePath(rootPath), { readonly: true });
    if (hasTable(database, DRIZZLE_MIGRATIONS_TABLE)) return false;
    if (hasTable(database, "local_store_metadata")) return true;
  } catch (error) {
    throw new SqliteStateError("cannot inspect existing LocalStore database", error);
  } finally {
    database?.close(true);
  }
  // An existing file without either baseline is also about to be initialized.
  await assertCanInitializeDatabase(rootPath);
  return false;
}

async function discardLegacyDerivedState(rootPath: string): Promise<void> {
  await Promise.all([
    rm(join(rootPath, "operations"), { recursive: true, force: true }),
    rm(join(rootPath, "indexes", "keyword"), { recursive: true, force: true }),
    rm(join(rootPath, "indexes", "semantic"), { recursive: true, force: true }),
  ]);
}

/** A baseline reset is a reindex-style recovery event, so it gets a fresh tuple. */
function nextBaselineManifest(manifest: InstalledPacksManifest): InstalledPacksManifest {
  if (
    !Number.isSafeInteger(manifest.generation) ||
    !Number.isSafeInteger(manifest.effectiveRevision) ||
    manifest.generation === Number.MAX_SAFE_INTEGER ||
    manifest.effectiveRevision === Number.MAX_SAFE_INTEGER
  ) {
    throw new StoreRecoveryRequiredError("Legacy LocalStore counters cannot advance safely");
  }
  return Object.freeze({
    schemaVersion: manifest.schemaVersion,
    generation: manifest.generation + 1,
    effectiveRevision: manifest.effectiveRevision + 1,
    packs: manifest.packs,
  });
}

async function publishRebuiltDatabase(rootPath: string, fullRefresh: boolean): Promise<void> {
  const path = sqlitePath(rootPath);
  const stagingPath = `${path}.next-${crypto.randomUUID()}`;
  let database: Database | undefined;
  const manifest = await tryReadManifest(rootPath);
  if (manifest === undefined) {
    throw new StoreRecoveryRequiredError(
      "Legacy LocalStore has no manifest from which to rebuild its SQLite projection",
    );
  }
  try {
    const effectivePractices = await rebuildEffectivePracticesFromManifest(rootPath, manifest);
    const targetManifest = fullRefresh ? nextBaselineManifest(manifest) : manifest;
    const fullRefreshDelta = diffEffectivePractices([], effectivePractices);

    database = new Database(stagingPath);
    migrateDatabase(database);
    const connection = createSqliteConnection(database, localStoreDatabaseDefinition.schema);
    writeDerivedState(connection.orm, {
      generation: targetManifest.generation,
      effectiveRevision: targetManifest.effectiveRevision,
      activePacks: targetManifest.packs,
      effectivePractices,
      ...(fullRefresh
        ? {
            revisionNotification: { delta: fullRefreshDelta, supersedesPending: true },
            clearRevisionLog: true,
          }
        : {}),
    });
    const snapshot = readLocalStoreSnapshot(connection.orm);
    if (
      snapshot === undefined ||
      snapshot.metadata.generation !== targetManifest.generation ||
      snapshot.metadata.effectiveRevision !== targetManifest.effectiveRevision
    ) {
      throw new StoreRecoveryRequiredError(
        "Legacy LocalStore rebuild did not produce a valid snapshot",
      );
    }
    connection.close();
    database = undefined;

    await discardLegacyDerivedState(rootPath);
    const journal = fullRefresh
      ? createOperationJournalRecord("reindex", manifest, targetManifest)
      : undefined;
    if (journal !== undefined) {
      await writeOperationJournal(rootPath, journal);
      await writeManifest(rootPath, targetManifest);
    }
    await Promise.all([rm(`${path}-wal`, { force: true }), rm(`${path}-shm`, { force: true })]);
    await rename(stagingPath, path);
    if (journal !== undefined) await clearOperationJournal(rootPath, journal.operationId);
  } catch (error) {
    if (error instanceof StoreRecoveryRequiredError) throw error;
    throw new StoreRecoveryRequiredError(
      "Legacy LocalStore cannot be rebuilt from its manifest and Pack artifacts",
    );
  } finally {
    database?.close(true);
    await rm(stagingPath, { force: true }).catch(() => undefined);
  }
}

/** Reset a legacy manual SQLite projection while the Store mutation lock is already held. */
export async function resetLegacyStoreUnderLock(
  rootPath: string,
  options: { readonly fullRefresh?: boolean } = {},
): Promise<boolean> {
  if (!(await isLegacyStore(rootPath))) return false;
  await assertLegacyJournalsReplaceable(rootPath);
  await publishRebuiltDatabase(rootPath, options.fullRefresh !== false);
  return true;
}

/** Ensure ordinary readers reset a legacy Store before any journal recovery attempts. */
export async function ensureCurrentStoreBaseline(rootPath: string): Promise<boolean> {
  await mkdir(rootPath, { recursive: true });
  if (!(await isLegacyStore(rootPath))) return false;
  const lock = await acquireMutationLock(rootPath);
  try {
    return await resetLegacyStoreUnderLock(rootPath);
  } finally {
    await lock.release();
  }
}
