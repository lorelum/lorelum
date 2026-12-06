import { lstat, mkdir, readlink, realpath, symlink, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

import { isPortablePackName } from "@lorelum/format";

import { StoreRecoveryRequiredError } from "../errors";
import type { InstalledPackManifestEntry } from "../manifest/manifest-store";

import { artifactPath } from "./artifact-store";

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
    if (existingTarget === expectedTarget) return;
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

/**
 * Lock-free read-side locator check/repair: verifies the target artifact exists
 * and repairs a missing `current` symlink, but never overwrites an existing live
 * symlink pointing to another (e.g. concurrently upgraded) artifact.
 */
export async function ensureCurrentPackLocator(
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
  try {
    const existing = await lstat(current);
    if (!existing.isSymbolicLink()) {
      throw new StoreRecoveryRequiredError(
        `public current locator is not a link for ${entry.storageKey}`,
      );
    }
    const existingTarget = await readlink(current).catch(() => undefined);
    const expectedTarget =
      process.platform === "win32" ? await realpath(targetDir) : entry.artifactDigest;
    if (existingTarget === expectedTarget) return;
    // If a concurrent upgrade already switched `current` to a newer existing artifact,
    // leave it alone instead of regressing it back to our stale read snapshot.
    if (existingTarget !== undefined) {
      const resolvedTarget =
        process.platform === "win32"
          ? existingTarget
          : join(rootPath, "packs", entry.storageKey, existingTarget);
      const liveTarget = await lstat(resolvedTarget).catch(() => undefined);
      if (liveTarget !== undefined && !liveTarget.isSymbolicLink() && liveTarget.isDirectory()) {
        return;
      }
    }
    // Dangling symlink: repair only if no live target exists.
    await unlink(current).catch(() => undefined);
  } catch (error) {
    if (error instanceof StoreRecoveryRequiredError) throw error;
    if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
      throw new StoreRecoveryRequiredError(
        `cannot inspect current locator for ${entry.storageKey}`,
        error,
      );
    }
  }

  const expectedTarget =
    process.platform === "win32" ? await realpath(targetDir) : entry.artifactDigest;
  await mkdir(join(rootPath, "packs", entry.storageKey), { recursive: true });
  try {
    await symlink(expectedTarget, current, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    // Another concurrent reader or writer created `current` first — leave it in place.
    if ((error as NodeJS.ErrnoException | null)?.code === "EEXIST") return;
    throw new StoreRecoveryRequiredError(
      `cannot publish current locator for ${entry.storageKey}`,
      error,
    );
  }
}

export async function ensureCurrentPackLocators(
  rootPath: string,
  packs: readonly Pick<InstalledPackManifestEntry, "storageKey" | "artifactDigest">[],
): Promise<void> {
  await Promise.all(packs.map((entry) => ensureCurrentPackLocator(rootPath, entry)));
}
