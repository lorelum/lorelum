import { lstat, mkdir, opendir, rename, rmdir } from "node:fs/promises";
import { join } from "node:path";

import { replaceCurrentPackLocator } from "../storage/artifacts/current-locator";
import { StoreRecoveryRequiredError } from "../storage/errors";
import { clearOperationJournal } from "../storage/journal/operation-journal";
import {
  writeManifest,
  type InstalledPackManifestEntry,
  type InstalledPacksManifest,
} from "../storage/manifest/manifest-store";

/* eslint-disable no-await-in-loop -- each completed rename is a replayable crash boundary */

/** Internal scheduling seam: observations are after the named filesystem/SQLite operation. */
export type LayoutCheckpoint = (
  step: "journal" | "staged" | "committed" | "published" | "manifest" | "cleaned" | "cleared",
  packName?: string,
) => void | Promise<void>;

function slotsPath(rootPath: string, operationId: string): string {
  return join(rootPath, "packs", `.migrate-${operationId}`);
}

export async function statIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function occupied(path: string): never {
  throw new StoreRecoveryRequiredError(
    `Pack layout migration is blocked at ${path}. Back up and move the obstruction, then retry pack migrate on the same Store.`,
  );
}

/** Check only the registered container, active digest, and replaceable derived link. */
async function checkContainer(path: string, entry: InstalledPackManifestEntry): Promise<void> {
  if (!(await statIfPresent(path))?.isDirectory()) {
    throw new StoreRecoveryRequiredError(
      `Missing or unsafe Pack directory for ${entry.packName}: ${path}`,
    );
  }
  const artifact = join(path, entry.artifactDigest);
  if (!(await statIfPresent(artifact))?.isDirectory()) {
    throw new StoreRecoveryRequiredError(
      `Missing or unsafe active artifact for ${entry.packName}: ${artifact}`,
    );
  }
  const locator = join(path, "current");
  const current = await statIfPresent(locator);
  if (current !== undefined && !current.isSymbolicLink()) occupied(locator);
}

export async function preflightPackLayout(
  rootPath: string,
  operationId: string,
  oldManifest: InstalledPacksManifest,
  target: InstalledPacksManifest,
): Promise<void> {
  if (oldManifest.packs.length === 0) return;
  const packs = join(rootPath, "packs");
  if (!(await statIfPresent(packs))?.isDirectory()) occupied(packs);
  const slots = slotsPath(rootPath, operationId);
  if (await statIfPresent(slots)) occupied(slots);
  const vacated = new Set(oldManifest.packs.map((entry) => entry.storageKey));
  for (const [i, entry] of oldManifest.packs.entries()) {
    await checkContainer(join(packs, entry.storageKey), entry);
    const key = target.packs[i]!.storageKey;
    if (vacated.has(key)) continue;
    const path = join(packs, key);
    const existing = await statIfPresent(path);
    if (!existing) continue;
    if (!existing.isDirectory()) occupied(path);
    const directory = await opendir(path);
    try {
      if ((await directory.read()) !== null) occupied(path);
    } finally {
      await directory.close();
    }
  }
}

export async function stagePackLayout(
  rootPath: string,
  operationId: string,
  oldManifest: InstalledPacksManifest,
  checkpoint?: LayoutCheckpoint,
): Promise<void> {
  if (oldManifest.packs.length === 0) return;
  const slots = slotsPath(rootPath, operationId);
  await mkdir(slots);
  for (const entry of oldManifest.packs) {
    const slot = join(slots, entry.packName);
    if (await statIfPresent(slot)) occupied(slot);
    await rename(join(rootPath, "packs", entry.storageKey), slot);
    await checkpoint?.("staged", entry.packName);
  }
}

/**
 * SQLite selected this image under the writer lock. Before commit, each Pack can
 * only be at its old key or in its slot. After commit it can only be in the slot
 * or at its new key. Never infer Pack ownership from an overlapping old name.
 */
export async function finishPackLayoutMigration(
  rootPath: string,
  operationId: string,
  selected: InstalledPacksManifest,
  manifestAlreadyPublished: boolean,
  checkpoint?: LayoutCheckpoint,
): Promise<void> {
  try {
    const packs = join(rootPath, "packs");
    const slots = slotsPath(rootPath, operationId);
    if (selected.packs.length > 0) {
      if (!(await statIfPresent(packs))?.isDirectory()) occupied(packs);
      const workspace = await statIfPresent(slots);
      if (workspace && !workspace.isDirectory()) occupied(slots);
      for (const entry of selected.packs) {
        const slot = join(slots, entry.packName);
        const destination = join(packs, entry.storageKey);
        if (workspace && (await statIfPresent(slot))) {
          await checkContainer(slot, entry);
          const occupant = await statIfPresent(destination);
          if (occupant) {
            // The only permissible two-location case is a reusable empty v2
            // destination. rmdir is deliberately nonrecursive and rejects races.
            if (selected.schemaVersion !== 2 || !occupant.isDirectory()) occupied(destination);
            try {
              await rmdir(destination);
            } catch (error) {
              if (["ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) {
                occupied(destination);
              }
              throw error;
            }
          }
          await rename(slot, destination);
          await checkpoint?.("published", entry.packName);
        } else {
          await checkContainer(destination, entry);
        }
        // A relocated Windows junction may still point into the other layout.
        // Repair from the manifest's digest at the final location, never from current.
        await replaceCurrentPackLocator(rootPath, entry);
      }
    }
    if (!manifestAlreadyPublished) await writeManifest(rootPath, selected);
    await checkpoint?.("manifest");
    if (selected.packs.length > 0 && (await statIfPresent(slots))) await rmdir(slots);
    await checkpoint?.("cleaned");
    await clearOperationJournal(rootPath, operationId);
    await checkpoint?.("cleared");
  } catch (error) {
    throwLayoutIoError(rootPath, error);
  }
}

/** Preserve blocked operations and report paths derived from this Store, not user payloads. */
export function throwLayoutIoError(rootPath: string, error: unknown): never {
  if (error instanceof Error && "code" in error && "path" in error) {
    const { path, dest, code } = error as NodeJS.ErrnoException & { dest?: string };
    throw new StoreRecoveryRequiredError(
      `Pack layout migration in ${rootPath}: ${code} at ${path}${dest ? ` -> ${dest}` : ""}. Close open handles or move the obstruction, then retry pack migrate on the same Store.`,
    );
  }
  throw error;
}
