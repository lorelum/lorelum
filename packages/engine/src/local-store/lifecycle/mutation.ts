import { access, mkdir } from "node:fs/promises";

import type { LocalStoreRepository } from "../../persistence/repositories/local-store";
import type { EffectivePractice, PracticeSource } from "../model";
import {
  MANIFEST_SCHEMA_VERSION,
  tryReadManifest,
  writeManifest,
  type InstalledPackManifestEntry,
  type InstalledPacksManifest,
} from "../storage/manifest/manifest-store";
import { acquireMutationLock } from "../storage/mutation-lock";
import { openLocalStoreRepository, sqlitePath } from "../storage/sqlite/database";
import type { StoreMetadataSnapshot } from "../storage/sqlite/snapshot-reader";
import { ManifestError, SqliteStateError, StoreRecoveryRequiredError } from "../storage/errors";

export interface MutationContext {
  readonly repository: LocalStoreRepository;
  readonly metadata: StoreMetadataSnapshot | undefined;
  readonly generation: number;
  readonly effectiveRevision: number;
  readonly activePacks: readonly InstalledPackManifestEntry[];
}

export interface MutationLockOptions {
  readonly waitMs?: number;
  readonly openRepository?: ((rootPath: string) => Promise<LocalStoreRepository>) | undefined;
}

export function activeSources(
  effectivePractices: readonly EffectivePractice[],
): readonly PracticeSource[] {
  return effectivePractices.flatMap((practice) => practice.sources);
}

/** Best-effort backup mirror of installed-packs.json for reindex recovery if SQLite is lost. */
export async function syncBackupManifest(
  rootPath: string,
  state: {
    readonly generation: number;
    readonly effectiveRevision: number;
    readonly packs: readonly InstalledPackManifestEntry[];
  },
): Promise<boolean> {
  const manifest: InstalledPacksManifest = {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    generation: state.generation,
    effectiveRevision: state.effectiveRevision,
    packs: state.packs,
  };
  try {
    await writeManifest(rootPath, manifest);
    return true;
  } catch {
    return false;
  }
}

/**
 * Run one Store mutation under the cross-process mutation lock against SQLite WAL.
 * SQLite is the single operational source of truth; lock and connection are always released.
 */
export async function withStoreMutation<T>(
  rootPath: string,
  run: (context: MutationContext) => Promise<T>,
  options: MutationLockOptions = {},
): Promise<T> {
  await mkdir(rootPath, { recursive: true });
  const lock = await acquireMutationLock(rootPath, {
    ...(options.waitMs === undefined ? {} : { waitMs: options.waitMs }),
  });
  let repository: LocalStoreRepository | undefined;
  try {
    if (options.openRepository === undefined) {
      const dbExists = await access(sqlitePath(rootPath)).then(
        () => true,
        (error) => {
          if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return false;
          throw error;
        },
      );
      if (!dbExists) {
        const backup = await tryReadManifest(rootPath);
        if (backup !== undefined && backup.packs.length > 0) {
          throw new StoreRecoveryRequiredError(
            "LocalStore database is missing while installed Packs exist; run reindex to rebuild.",
          );
        }
      }
    }
    repository = await (options.openRepository ?? openLocalStoreRepository)(rootPath);
    const { metadata, activePacks } = repository.transaction(() => {
      const currentMetadata = repository!.readStoreMetadata();
      const currentPacks = currentMetadata === undefined ? [] : repository!.readActivePackEntries();
      return { metadata: currentMetadata, activePacks: currentPacks };
    });
    return await run({
      repository,
      metadata,
      generation: metadata?.generation ?? 0,
      effectiveRevision: metadata?.effectiveRevision ?? 0,
      activePacks,
    });
  } catch (error) {
    if (error instanceof SqliteStateError || error instanceof ManifestError) {
      throw new StoreRecoveryRequiredError(error.message, error);
    }
    throw error;
  } finally {
    repository?.close();
    await lock.release();
  }
}
