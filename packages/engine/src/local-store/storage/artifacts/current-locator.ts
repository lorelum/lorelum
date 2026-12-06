import { lstat, mkdir, readlink, realpath, symlink, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

import { isPortablePackName } from "@lorelum/format/primitives";

import { StoreRecoveryRequiredError } from "../errors";
import type { InstalledPackManifestEntry } from "../manifest/manifest-store";
import { acquireMutationLock } from "../mutation-lock";
import { openLocalStoreRepositoryReadonly } from "../sqlite/database";

import { artifactPath } from "./artifact-store";

function normalizeLinkTarget(target: string): string {
  if (process.platform !== "win32") return target;
  return target
    .replace(/^\\\\\?\\/, "")
    .replace(/[\\/]+$/, "")
    .toLowerCase();
}

/** The public filesystem root returned for an active Pack (`packs/<packName>/current`). */
export function currentPackRoot(rootPath: string, storageKey: string): string {
  if (!isPortablePackName(storageKey)) {
    throw new StoreRecoveryRequiredError("active Pack storage key is unsafe");
  }
  return join(rootPath, "packs", storageKey, "current");
}

/** Reject installing over an unmanaged non-directory container or existing `current` entry. */
export async function assertPackLocatorAvailable(
  rootPath: string,
  storageKey: string,
): Promise<void> {
  const current = currentPackRoot(rootPath, storageKey);
  try {
    const container = await lstat(dirname(current));
    if (!container.isDirectory()) {
      throw new StoreRecoveryRequiredError(`Pack container is occupied: ${dirname(current)}`);
    }
    await lstat(current);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return;
    throw error;
  }
  throw new StoreRecoveryRequiredError(`Pack locator is occupied: ${current}`);
}

export async function replaceCurrentPackLocator(
  rootPath: string,
  entry: Pick<InstalledPackManifestEntry, "storageKey" | "artifactDigest">,
): Promise<void> {
  const targetDir = artifactPath(rootPath, entry.storageKey, entry.artifactDigest);
  try {
    const info = await lstat(targetDir);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new StoreRecoveryRequiredError(`Pack artifact is invalid for ${entry.storageKey}`);
    }
  } catch (error) {
    if (error instanceof StoreRecoveryRequiredError) throw error;
    throw new StoreRecoveryRequiredError(`Pack artifact is missing for ${entry.storageKey}`, error);
  }
  const current = currentPackRoot(rootPath, entry.storageKey);
  const expectedTarget =
    process.platform === "win32" ? await realpath(targetDir) : entry.artifactDigest;

  try {
    const existing = await lstat(current);
    if (!existing.isSymbolicLink()) {
      throw new StoreRecoveryRequiredError(
        `public current locator is not a link for ${entry.storageKey}`,
      );
    }
    const existingTarget = await readlink(current).catch(() => undefined);
    if (
      existingTarget !== undefined &&
      normalizeLinkTarget(existingTarget) === normalizeLinkTarget(expectedTarget)
    ) {
      return;
    }
    await unlink(current);
  } catch (error) {
    if (error instanceof StoreRecoveryRequiredError) throw error;
    if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
      throw new StoreRecoveryRequiredError(
        `cannot inspect current locator for ${entry.storageKey}`,
        error,
      );
    }
  }

  await mkdir(join(rootPath, "packs", entry.storageKey), { recursive: true });
  try {
    await symlink(expectedTarget, current, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    throw new StoreRecoveryRequiredError(
      `cannot publish current locator for ${entry.storageKey}`,
      error,
    );
  }
}

export async function removeCurrentPackLocator(
  rootPath: string,
  storageKey: string,
): Promise<void> {
  const current = currentPackRoot(rootPath, storageKey);
  try {
    const existing = await lstat(current);
    if (!existing.isSymbolicLink()) {
      throw new StoreRecoveryRequiredError(
        `public current locator is not a link for ${storageKey}`,
      );
    }
    await unlink(current);
  } catch (error) {
    if (error instanceof StoreRecoveryRequiredError) throw error;
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return;
    throw new StoreRecoveryRequiredError(`cannot remove current locator for ${storageKey}`, error);
  }
}

export async function syncCurrentPackLocators(
  rootPath: string,
  packs: readonly Pick<InstalledPackManifestEntry, "storageKey" | "artifactDigest">[],
): Promise<void> {
  await Promise.all(packs.map((entry) => replaceCurrentPackLocator(rootPath, entry)));
}

export type EnsureCurrentPackLocatorResult = "ok" | "stale";

/**
 * Read-side locator check/repair:
 * - Fast path (lock-free): verifies the artifact exists and `current` already points to it.
 * - Slow path (only on missing/mismatched link): acquires the mutation lock and re-reads
 *   SQLite's authoritative `active_packs` row so an interrupted upgrade repairs `current`
 *   forward to the committed version while a stale concurrent reader never rolls `current`
 *   back to an older artifact.
 */
export async function ensureCurrentPackLocator(
  rootPath: string,
  entry: Pick<InstalledPackManifestEntry, "storageKey" | "artifactDigest">,
): Promise<EnsureCurrentPackLocatorResult> {
  const targetDir = artifactPath(rootPath, entry.storageKey, entry.artifactDigest);
  try {
    const info = await lstat(targetDir);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new StoreRecoveryRequiredError(`Pack artifact is invalid for ${entry.storageKey}`);
    }
  } catch (error) {
    if (error instanceof StoreRecoveryRequiredError) throw error;
    throw new StoreRecoveryRequiredError(`Pack artifact is missing for ${entry.storageKey}`, error);
  }
  const current = currentPackRoot(rootPath, entry.storageKey);
  const expectedTarget =
    process.platform === "win32" ? await realpath(targetDir) : entry.artifactDigest;

  let existingPointsToLiveOther = false;
  try {
    const existing = await lstat(current);
    if (!existing.isSymbolicLink()) {
      throw new StoreRecoveryRequiredError(
        `public current locator is not a link for ${entry.storageKey}`,
      );
    }
    const existingTarget = await readlink(current).catch(() => undefined);
    if (
      existingTarget !== undefined &&
      normalizeLinkTarget(existingTarget) === normalizeLinkTarget(expectedTarget)
    ) {
      return "ok";
    }
    if (existingTarget !== undefined) {
      const resolvedTarget =
        process.platform === "win32"
          ? existingTarget
          : join(rootPath, "packs", entry.storageKey, existingTarget);
      const liveTarget = await lstat(resolvedTarget).catch(() => undefined);
      existingPointsToLiveOther =
        liveTarget !== undefined && !liveTarget.isSymbolicLink() && liveTarget.isDirectory();
    }
  } catch (error) {
    if (error instanceof StoreRecoveryRequiredError) throw error;
    if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
      throw new StoreRecoveryRequiredError(
        `cannot inspect current locator for ${entry.storageKey}`,
        error,
      );
    }
  }

  // Slow path: serialize with writers and consult SQLite before changing `current`.
  const lock = await acquireMutationLock(rootPath);
  try {
    const repository = await openLocalStoreRepositoryReadonly(rootPath);
    if (repository !== undefined) {
      let committed: InstalledPackManifestEntry | undefined;
      try {
        committed = repository
          .readActivePackEntries()
          .find((pack) => pack.storageKey === entry.storageKey);
      } finally {
        repository.close();
      }
      if (committed === undefined) return "stale";
      if (committed.artifactDigest !== entry.artifactDigest) {
        // A newer upgrade committed in SQLite; ensure `current` reflects it, never our stale read.
        await replaceCurrentPackLocator(rootPath, committed);
        return "stale";
      }
      await replaceCurrentPackLocator(rootPath, committed);
      return "ok";
    }
    // No store.sqlite on disk (e.g. standalone unit test): only repair missing/dangling links.
    if (!existingPointsToLiveOther) {
      await replaceCurrentPackLocator(rootPath, entry);
    }
    return "ok";
  } finally {
    await lock.release();
  }
}

export async function ensureCurrentPackLocators(
  rootPath: string,
  packs: readonly Pick<InstalledPackManifestEntry, "storageKey" | "artifactDigest">[],
): Promise<EnsureCurrentPackLocatorResult> {
  const results = await Promise.all(
    packs.map((entry) => ensureCurrentPackLocator(rootPath, entry)),
  );
  return results.includes("stale") ? "stale" : "ok";
}
