import { mkdir } from "node:fs/promises";
import { isPortablePackName } from "@lorelum/format";

import type { LocalStoreRepository } from "../../persistence/repositories/local-store";
import { currentPackRoot } from "../storage/artifacts/current-locator";
import { LocalStoreStorageError, StoreRecoveryRequiredError } from "../storage/errors";
import {
  createOperationJournalRecord,
  writeOperationJournal,
} from "../storage/journal/operation-journal";
import {
  installedPackEntriesEqual,
  storageKeyFor,
  type InstalledPacksManifest,
} from "../storage/manifest/manifest-store";
import { acquireMutationLock } from "../storage/mutation-lock";
import { openLocalStoreRepository } from "../storage/sqlite/database";
import { resetLegacyStoreUnderLock } from "../storage/sqlite/legacy-reset";
import { nextStoreCounter } from "./counters";
import {
  finishPackLayoutMigration,
  preflightPackLayout,
  stagePackLayout,
  throwLayoutIoError,
  type LayoutCheckpoint,
} from "./pack-layout-recovery";
import { runStoreRecovery } from "./recovery";

/** Explicit offline alpha conversion. The SQLite commit separates the two rename rounds. */
export async function migratePackLayout(
  rootPath: string,
  checkpoint?: LayoutCheckpoint,
): Promise<{ layoutVersion: 2; migrated: number }> {
  await mkdir(rootPath, { recursive: true });
  const lock = await acquireMutationLock(rootPath);
  let repository: LocalStoreRepository | undefined;
  try {
    // The layout change itself must not issue a content revision or index notification.
    await resetLegacyStoreUnderLock(rootPath, { fullRefresh: false });
    repository = await openLocalStoreRepository(rootPath);
    // A clean v1 image must be inspected with lstat *before* any derived link repair.
    const { manifest } = await runStoreRecovery(rootPath, repository, false);
    if (!installedPackEntriesEqual(repository.readActivePackEntries(), manifest.packs)) {
      throw new StoreRecoveryRequiredError(
        `${rootPath}: SQLite Active Pack rows differ from the manifest`,
      );
    }
    if (manifest.schemaVersion === 2) return { layoutVersion: 2, migrated: 0 };

    const target: InstalledPacksManifest = {
      ...manifest,
      schemaVersion: 2,
      generation: nextStoreCounter(manifest.generation, "generation"),
      packs: manifest.packs.map((entry) => {
        if (!isPortablePackName(entry.packName)) {
          throw new StoreRecoveryRequiredError(
            `Pack ${entry.packName} cannot use layout v2. Copy any materials you need from ${currentPackRoot(rootPath, entry.storageKey)} outside the Store, then run lore pack remove ${entry.packName} on the same Store and retry pack migrate.`,
          );
        }
        return { ...entry, storageKey: storageKeyFor(2, entry.packName) };
      }),
    };
    const journal = createOperationJournalRecord("migrate-layout", manifest, target);
    await preflightPackLayout(rootPath, journal.operationId, manifest, target);
    await writeOperationJournal(rootPath, journal);
    await checkpoint?.("journal");
    await stagePackLayout(rootPath, journal.operationId, manifest, checkpoint);
    repository.commitPackMetadata(target, true);
    await checkpoint?.("committed");
    await finishPackLayoutMigration(rootPath, journal.operationId, target, false, checkpoint);
    return { layoutVersion: 2, migrated: target.packs.length };
  } catch (error) {
    if (error instanceof LocalStoreStorageError) {
      throw new StoreRecoveryRequiredError(`${rootPath}: ${error.message}`);
    }
    return throwLayoutIoError(rootPath, error);
  } finally {
    repository?.close();
    await lock.release();
  }
}
