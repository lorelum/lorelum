import { mkdir, rm } from "node:fs/promises";

import type { LocalStoreRepository } from "../../persistence/repositories/local-store";
import { diffEffectivePractices } from "../model";
import { syncCurrentPackLocators } from "../storage/artifacts/current-locator";
import { rebuildEffectivePracticesFromManifest } from "../storage/artifacts/rebuild";
import { SqliteStateError, StoreRecoveryRequiredError } from "../storage/errors";
import {
  createEmptyManifest,
  MANIFEST_SCHEMA_VERSION,
  readManifest,
  tryReadManifest,
  type InstalledPacksManifest,
} from "../storage/manifest/manifest-store";
import { acquireMutationLock } from "../storage/mutation-lock";
import { openLocalStoreRepository, sqlitePath } from "../storage/sqlite/database";
import { syncBackupManifest } from "./mutation";
import type { ReindexResult } from "./types";

function sqliteErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4; depth++) {
    if (typeof current !== "object" || current === null) return undefined;
    if ("code" in current && typeof current.code === "string") return current.code;
    current = "rootCause" in current ? current.rootCause : undefined;
  }
  return undefined;
}

function sqliteErrorMessage(error: unknown): string {
  let current: unknown = error;
  const messages: string[] = [];
  for (let depth = 0; depth < 4; depth++) {
    if (typeof current !== "object" || current === null) break;
    if ("message" in current && typeof current.message === "string") {
      messages.push(current.message);
    }
    current = "rootCause" in current ? current.rootCause : undefined;
  }
  return messages.join(": ");
}

function isRebuildableStructuralError(error: unknown): boolean {
  const code = sqliteErrorCode(error);
  if (code === "SQLITE_CORRUPT" || code === "SQLITE_NOTADB") return true;
  return /no such (?:table|column)|malformed database schema/i.test(sqliteErrorMessage(error));
}

async function recreateDatabase(rootPath: string): Promise<LocalStoreRepository> {
  await Promise.all(
    ["", "-wal", "-shm"].map((suffix) => rm(sqlitePath(rootPath) + suffix, { force: true })),
  );
  return openLocalStoreRepository(rootPath);
}

/**
 * Recovery entry point: re-validates every active Pack artifact on disk via its
 * SHA-256 digest and format parser, recreates SQLite if structurally corrupt,
 * and issues a fresh `(generation, effectiveRevision)`.
 */
export async function reindexStore(rootPath: string): Promise<ReindexResult> {
  await mkdir(rootPath, { recursive: true });
  const lock = await acquireMutationLock(rootPath);
  let repository: LocalStoreRepository | undefined;
  try {
    let manifest: InstalledPacksManifest | undefined;
    try {
      repository = await openLocalStoreRepository(rootPath);
      const metadata = repository.readStoreMetadata();
      if (metadata !== undefined) {
        manifest = {
          schemaVersion: MANIFEST_SCHEMA_VERSION,
          generation: metadata.generation,
          effectiveRevision: metadata.effectiveRevision,
          packs: repository.readActivePackEntries(),
        };
      }
    } catch (error) {
      if (
        error instanceof SqliteStateError &&
        (error.message.includes("newer than supported") ||
          error.message.includes("migration history is unsupported"))
      ) {
        throw new StoreRecoveryRequiredError(error.message, error);
      }
      if (!isRebuildableStructuralError(error) && !(error instanceof SqliteStateError)) {
        throw error;
      }
      // Read the backup manifest BEFORE wiping a damaged SQLite file so an unreadable or
      // missing backup never silently discards an existing database into an empty Store.
      manifest = await readManifest(rootPath);
      repository?.close();
      repository = undefined;
      repository = await recreateDatabase(rootPath);
    }

    if (manifest === undefined) {
      manifest = (await tryReadManifest(rootPath)) ?? createEmptyManifest();
    } else {
      // If SQLite is empty/freshly recreated, prefer an existing backup manifest when present.
      const backup = await tryReadManifest(rootPath).catch(() => undefined);
      if (
        backup !== undefined &&
        manifest.generation === 0 &&
        manifest.packs.length === 0 &&
        backup.packs.length > 0
      ) {
        manifest = backup;
      }
    }

    // Re-read authoritative backup manifest if SQLite failed to yield packs and backup is malformed.
    if (manifest.packs.length === 0 && manifest.generation === 0) {
      const checked = await readManifest(rootPath).catch((error) => {
        if ((error as { rootCause?: NodeJS.ErrnoException } | null)?.rootCause?.code === "ENOENT") {
          return undefined;
        }
        throw error;
      });
      if (checked !== undefined) manifest = checked;
    }

    const rebuilt = await rebuildEffectivePracticesFromManifest(rootPath, manifest);
    const delta = diffEffectivePractices([], rebuilt.effectivePractices);
    const targetGeneration = manifest.generation + 1;
    const targetRevision = manifest.effectiveRevision + 1;

    const derivedState = {
      generation: targetGeneration,
      effectiveRevision: targetRevision,
      activePacks: rebuilt.packs,
      effectivePractices: rebuilt.effectivePractices,
      clearRevisionLog: true,
    } as const;

    try {
      repository!.writeDerivedState(derivedState);
    } catch (error) {
      if (!isRebuildableStructuralError(error)) {
        throw new StoreRecoveryRequiredError(
          error instanceof Error ? error.message : String(error),
          error,
        );
      }
      repository?.close();
      repository = await recreateDatabase(rootPath);
      repository.writeDerivedState(derivedState);
    }

    await syncCurrentPackLocators(rootPath, rebuilt.packs);
    const cleanupPending = !(await syncBackupManifest(rootPath, {
      generation: targetGeneration,
      effectiveRevision: targetRevision,
      packs: rebuilt.packs,
    }));

    return {
      generation: targetGeneration,
      effectiveRevision: targetRevision,
      delta,
      diagnostics: [],
      cleanupPending,
    };
  } finally {
    repository?.close();
    await lock.release();
  }
}
