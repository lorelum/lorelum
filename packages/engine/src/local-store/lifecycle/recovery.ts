import type {
  LocalStoreRepository,
  StoreMetadataSnapshot,
} from "../../persistence/repositories/local-store";
import { StoreRecoveryRequiredError } from "../storage/errors";
import { syncCurrentPackLocators } from "../storage/artifacts/current-locator";
import {
  clearOperationJournal,
  listOperationJournals,
  readOperationJournal,
} from "../storage/journal/operation-journal";
import {
  createEmptyManifest,
  parseManifest,
  serializeManifest,
  tryReadManifest,
  writeManifest,
  type InstalledPacksManifest,
} from "../storage/manifest/manifest-store";
import { finishPackLayoutMigration } from "./pack-layout-recovery";

export interface RecoveryResult {
  manifest: InstalledPacksManifest;
  /** undefined means a fresh store whose SQLite has never been written. */
  metadata: StoreMetadataSnapshot | undefined;
}

function tupleEquals(
  left: { generation: number; effectiveRevision: number },
  right: { generation: number; effectiveRevision: number },
): boolean {
  return left.generation === right.generation && left.effectiveRevision === right.effectiveRevision;
}

function isManifestEqual(left: InstalledPacksManifest, right: InstalledPacksManifest): boolean {
  return serializeManifest(left) === serializeManifest(right);
}

function isUncommittedEmpty(manifest: InstalledPacksManifest): boolean {
  return (
    manifest.generation === 0 && manifest.effectiveRevision === 0 && manifest.packs.length === 0
  );
}

/**
 * Converge one journal record against SQLite's derived tuple (ADR 0007 §8):
 * - SQLite == journal target → publish the target manifest if it is not
 *   already active, then clear the journal.
 * - SQLite == journal old → atomically restore the old manifest, then clear.
 * - SQLite matches neither (partial commit / corrupt SQLite / single-field
 *   mismatch) → StoreRecoveryRequiredError; never expose a half state.
 */
async function reconcileJournal(
  rootPath: string,
  repository: LocalStoreRepository,
  operationId: string,
): Promise<void> {
  const record = await readOperationJournal(rootPath, operationId);
  const oldManifest = parseManifest(record.oldManifest, operationId);
  const targetManifest = parseManifest(record.targetManifest, operationId);
  const sqliteTuple = repository.readStoreMetadata();

  let selected: InstalledPacksManifest;
  if (sqliteTuple !== undefined && tupleEquals(sqliteTuple, targetManifest)) {
    selected = targetManifest;
  } else if (
    sqliteTuple === undefined
      ? isUncommittedEmpty(oldManifest) && repository.readActivePackEntries().length === 0
      : tupleEquals(sqliteTuple, oldManifest)
  ) {
    selected = oldManifest;
  } else {
    throw new StoreRecoveryRequiredError(
      `${rootPath}: SQLite tuple for journal ${operationId} matches neither preimage nor target`,
    );
  }

  const active = await tryReadManifest(rootPath);
  const opposite = selected === targetManifest ? oldManifest : targetManifest;
  const alreadyPublished = active !== undefined && isManifestEqual(active, selected);
  if (record.operationType === "migrate-layout") {
    // No generic locator repair until this image's containers are back in place.
    if (!active || (!alreadyPublished && !isManifestEqual(active, opposite))) {
      throw new StoreRecoveryRequiredError(
        `${rootPath}: active manifest does not match layout migration ${operationId}`,
      );
    }
    await finishPackLayoutMigration(rootPath, operationId, selected, alreadyPublished);
    return;
  }

  if (!alreadyPublished) {
    await writeManifest(rootPath, selected);
  }
  await syncCurrentPackLocators(rootPath, selected, opposite);
  await clearOperationJournal(rootPath, operationId);
}

/**
 * Run the cross-medium recovery check (ADR 0007 §8): converge every leftover
 * journal record, then verify the manifest's `(generation, effectiveRevision)`
 * tuple equals SQLite's derived tuple. Throws `StoreRecoveryRequiredError` on
 * any inconsistency; returns the converged manifest and SQLite metadata.
 *
 * Every caller holds the root's writer lock for all journal and locator repairs.
 */
export async function runStoreRecovery(
  rootPath: string,
  repository: LocalStoreRepository,
  repairLocators = true,
): Promise<RecoveryResult> {
  for (const operationId of await listOperationJournals(rootPath)) {
    // eslint-disable-next-line no-await-in-loop -- each journal converges the shared store state
    await reconcileJournal(rootPath, repository, operationId);
  }

  const manifest = await tryReadManifest(rootPath);
  const metadata = repository.readStoreMetadata();
  if (manifest === undefined) {
    if (metadata === undefined) {
      // Fresh store: nothing was ever committed. Treat as consistent empty.
      return { manifest: createEmptyManifest(), metadata: undefined };
    }
    throw new StoreRecoveryRequiredError(
      "SQLite has committed state but the active manifest is missing",
    );
  }
  if (metadata === undefined) {
    if (isUncommittedEmpty(manifest) && repository.readActivePackEntries().length === 0) {
      return { manifest, metadata: undefined };
    }
    throw new StoreRecoveryRequiredError(
      "the active manifest exists but SQLite was never committed",
    );
  }
  if (
    !tupleEquals(metadata, {
      generation: manifest.generation,
      effectiveRevision: manifest.effectiveRevision,
    })
  ) {
    throw new StoreRecoveryRequiredError(
      `manifest tuple (${manifest.generation}, ${manifest.effectiveRevision}) differs from SQLite tuple (${metadata.generation}, ${metadata.effectiveRevision})`,
    );
  }
  if (repairLocators) await syncCurrentPackLocators(rootPath, manifest);
  return { manifest, metadata };
}
