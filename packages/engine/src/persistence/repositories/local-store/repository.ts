import type { Database } from "bun:sqlite";
import { eq } from "drizzle-orm";

import { createSqliteConnection, type SqliteConnection } from "../../database/connection";
import { localStoreDatabaseDefinition } from "../../definitions";
import type { EffectivePractice } from "../../../local-store/model";
import type {
  InstalledPackManifestEntry,
  InstalledPacksManifest,
} from "../../../local-store/storage/manifest/manifest-store";
import { activePacks, localStoreMetadata } from "../../schemas/local-store";
import { LOCAL_STORE_SCHEMA_VERSION } from "../../../local-store/storage/sqlite/migrations";
import { SqliteStateError } from "../../../local-store/storage/errors";
import { readPractice } from "../../../local-store/storage/sqlite/practice-reader";
import {
  readEffectiveRevisionLog,
  type EffectiveRevisionLogEntry,
} from "../../../local-store/storage/sqlite/revision-log";
import {
  materializeEffectivePractices,
  materializeEffectivePracticesByIds,
  readActivePackEntries,
  readLocalStoreSnapshot,
  readPackPracticeCounts,
  readPackPracticeSummaries,
  readPracticeIdsForPack,
  readStoreMetadata,
  readTriggeredPractices,
  type LocalStoreSnapshot,
  type PackPracticeRow,
  type StoreMetadataSnapshot,
  type StoredTriggeredPractice,
} from "../../../local-store/storage/sqlite/snapshot-reader";
import {
  applyIncrementalDerivedState,
  writeDerivedState,
  type DerivedStoreState,
  type IncrementalDerivedStoreState,
} from "../../../local-store/storage/sqlite/state-writer";

export interface LocalStoreRepository {
  close(): void;
  transaction<T>(run: () => T): T;
  readStoreMetadata(): StoreMetadataSnapshot | undefined;
  readLocalStoreSnapshot(): LocalStoreSnapshot | undefined;
  readActivePackEntries(): readonly InstalledPackManifestEntry[];
  readPackPracticeCounts(): ReadonlyMap<string, number>;
  readPackPracticeSummaries(packName: string): readonly PackPracticeRow[];
  readPracticeIdsForPack(packName: string): readonly string[];
  readTriggeredPractices(): readonly StoredTriggeredPractice[];
  materializeEffectivePractices(metadata: StoreMetadataSnapshot): readonly EffectivePractice[];
  materializeEffectivePracticesByIds(
    metadata: StoreMetadataSnapshot,
    ids: readonly string[],
  ): readonly EffectivePractice[];
  readPractice(metadata: StoreMetadataSnapshot, practiceId: string): EffectivePractice | undefined;
  readEffectiveRevisionLog(afterRevision: number): readonly EffectiveRevisionLogEntry[];
  commitPackUpdateSource(
    packName: string,
    updateSource: unknown,
    target: Pick<InstalledPacksManifest, "generation" | "effectiveRevision">,
  ): void;
  writeDerivedState(state: DerivedStoreState): void;
  applyIncrementalDerivedState(state: IncrementalDerivedStoreState): void;
}

/** Wrap an already-open, migrated LocalStore connection for lifecycle use. */
export function createLocalStoreRepository(
  source: Database | SqliteConnection<typeof localStoreDatabaseDefinition.schema>,
): LocalStoreRepository {
  const connection =
    "orm" in source ? source : createSqliteConnection(source, localStoreDatabaseDefinition.schema);
  return {
    close() {
      connection.close();
    },
    transaction<T>(run: () => T): T {
      return connection.orm.transaction(run);
    },
    readStoreMetadata() {
      return readStoreMetadata(connection.orm);
    },
    readLocalStoreSnapshot() {
      return readLocalStoreSnapshot(connection.orm);
    },
    readActivePackEntries() {
      return readActivePackEntries(connection.orm);
    },
    readPackPracticeCounts() {
      return readPackPracticeCounts(connection.orm);
    },
    readPackPracticeSummaries(packName) {
      return readPackPracticeSummaries(connection.orm, packName);
    },
    readPracticeIdsForPack(packName) {
      return readPracticeIdsForPack(connection.orm, packName);
    },
    readTriggeredPractices() {
      return readTriggeredPractices(connection.orm);
    },
    materializeEffectivePractices(metadata) {
      return materializeEffectivePractices(connection.orm, metadata);
    },
    materializeEffectivePracticesByIds(metadata, ids) {
      return materializeEffectivePracticesByIds(connection.orm, metadata, ids);
    },
    readPractice(metadata, practiceId) {
      return readPractice(connection.orm, metadata, practiceId);
    },
    readEffectiveRevisionLog(afterRevision) {
      return readEffectiveRevisionLog(connection.orm, afterRevision);
    },
    commitPackUpdateSource(packName, updateSource, target) {
      try {
        connection.orm.transaction((tx) => {
          tx.update(activePacks)
            .set({
              updateSourceJson: updateSource === undefined ? null : JSON.stringify(updateSource),
            })
            .where(eq(activePacks.packName, packName))
            .run();
          tx.insert(localStoreMetadata)
            .values({
              singleton: 1,
              schemaVersion: LOCAL_STORE_SCHEMA_VERSION,
              installedPacksGeneration: target.generation,
              effectiveRevision: target.effectiveRevision,
            })
            .onConflictDoUpdate({
              target: localStoreMetadata.singleton,
              set: { installedPacksGeneration: target.generation },
            })
            .run();
        });
      } catch (error) {
        throw new SqliteStateError("cannot commit Pack metadata", error);
      }
    },
    writeDerivedState(state) {
      writeDerivedState(connection.orm, state);
    },
    applyIncrementalDerivedState(state) {
      applyIncrementalDerivedState(connection.orm, state);
    },
  };
}
