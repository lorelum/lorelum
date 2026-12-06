import { rm } from "node:fs/promises";

import { removePackSources } from "../model";
import { artifactPath } from "../storage/artifacts/artifact-store";
import { removeCurrentPackLocator } from "../storage/artifacts/current-locator";
import { PackNotInstalledError } from "./errors";
import { activeSources, syncBackupManifest, withStoreMutation } from "./mutation";
import type { UninstallResult } from "./types";

/**
 * Uninstall one Pack. Its sources are removed; an Effective Practice survives while
 * another active Pack still provides it, and is deleted when its last source disappears.
 */
export async function uninstallPack(rootPath: string, packName: string): Promise<UninstallResult> {
  return withStoreMutation(
    rootPath,
    async ({ repository, metadata, generation, effectiveRevision, activePacks }) => {
      const entry = activePacks.find((pack) => pack.packName === packName);
      if (entry === undefined) throw new PackNotInstalledError(packName);

      const affectedPracticeIds = repository.readPracticeIdsForPack(packName);
      const effectivePractices =
        metadata === undefined
          ? []
          : repository.materializeEffectivePracticesByIds(metadata, affectedPracticeIds);
      const reconciled = removePackSources(activeSources(effectivePractices), packName);
      const advances = reconciled.advancesEffectiveRevision;
      const targetGeneration = generation + 1;
      const targetRevision = advances ? effectiveRevision + 1 : effectiveRevision;
      const targetPacks = activePacks.filter((pack) => pack.packName !== packName);

      repository.applyIncrementalDerivedState({
        generation: targetGeneration,
        effectiveRevision: targetRevision,
        activePacks: targetPacks,
        effectivePractices: reconciled.effectivePractices,
        affectedPracticeIds,
        activePackMutation: { kind: "remove", packName },
        revisionLogDelta: advances ? reconciled.delta : undefined,
      });

      let cleanupPending = false;
      try {
        await removeCurrentPackLocator(rootPath, entry.storageKey);
      } catch {
        cleanupPending = true;
      }
      const backupSynced = await syncBackupManifest(rootPath, {
        generation: targetGeneration,
        effectiveRevision: targetRevision,
        packs: targetPacks,
      });
      if (!backupSynced) {
        cleanupPending = true;
      } else {
        try {
          await rm(artifactPath(rootPath, entry.storageKey, entry.artifactDigest), {
            recursive: true,
            force: true,
          });
        } catch {
          cleanupPending = true;
        }
      }

      return {
        generation: targetGeneration,
        effectiveRevision: targetRevision,
        delta: reconciled.delta,
        diagnostics: [],
        cleanupPending,
      };
    },
  );
}
