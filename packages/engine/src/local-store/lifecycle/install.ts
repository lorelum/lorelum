import { rm } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { buildReport, isPortablePackName, issue, type ValidationIssue } from "@lorelum/format";

import {
  diffEffectivePractices,
  PackValidationError,
  reconcileEffectivePractices,
  type PackCandidate,
} from "../model";
import { artifactPath, promoteArtifact } from "../storage/artifacts/artifact-store";
import {
  assertPackLocatorAvailable,
  currentPackRoot,
  replaceCurrentPackLocator,
} from "../storage/artifacts/current-locator";
import { writeSnapshotFromCandidate } from "../storage/artifacts/snapshot-writer";
import type { InstalledPackManifestEntry } from "../storage/manifest/manifest-store";
import { parsePackUpdateSource } from "../storage/manifest/update-source";

import {
  PackNotInstalledError,
  PackUpdateSourceChangedError,
  UpgradeRequiredError,
} from "./errors";
import { activeSources, syncBackupManifest, withStoreMutation } from "./mutation";
import type {
  HigherOnlyUpgradeOptions,
  InstallResult,
  UnchangedPackVersion,
  UpgradeOptions,
} from "./types";

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function entryForCandidate(
  candidate: PackCandidate,
  artifactDigest: string,
  updateSource: InstalledPackManifestEntry["updateSource"],
): InstalledPackManifestEntry {
  return {
    packName: candidate.pack.name,
    packVersion: candidate.pack.version,
    artifactDigest,
    storageKey: candidate.pack.name,
    installedAt: new Date().toISOString(),
    ...(candidate.pack.description === undefined
      ? {}
      : { description: candidate.pack.description }),
    ...(candidate.pack.applies_to === undefined ? {} : { appliesTo: candidate.pack.applies_to }),
    ...(updateSource === undefined ? {} : { updateSource }),
  };
}

function withPackEntry(
  packs: readonly InstalledPackManifestEntry[],
  entry: InstalledPackManifestEntry,
  replace: boolean,
): readonly InstalledPackManifestEntry[] {
  const next = replace
    ? packs.map((pack) => (pack.packName === entry.packName ? entry : pack))
    : [...packs, entry];
  return next.sort((l, r) => compareCodeUnits(l.packName, r.packName));
}

export function installOrUpgrade(
  rootPath: string,
  candidate: PackCandidate,
  mode: "install" | "upgrade",
  diagnostics?: readonly ValidationIssue[],
  options?: UpgradeOptions,
): Promise<InstallResult>;
export function installOrUpgrade(
  rootPath: string,
  candidate: PackCandidate,
  mode: "install" | "upgrade",
  diagnostics?: readonly ValidationIssue[],
  options?: UpgradeOptions | HigherOnlyUpgradeOptions,
): Promise<InstallResult | UnchangedPackVersion>;
export async function installOrUpgrade(
  rootPath: string,
  candidate: PackCandidate,
  mode: "install" | "upgrade",
  diagnostics: readonly ValidationIssue[] = [],
  options?: UpgradeOptions | HigherOnlyUpgradeOptions,
): Promise<InstallResult | UnchangedPackVersion> {
  if (!isPortablePackName(candidate.pack.name)) {
    throw new PackValidationError(
      buildReport([issue("error", "format", "pack.name", "Pack name is not portable.")]),
    );
  }
  const source =
    options === undefined ? undefined : parsePackUpdateSource(options.source, rootPath);

  return withStoreMutation(
    rootPath,
    async ({ repository, metadata, generation, effectiveRevision, activePacks }) => {
      const existingEntry = activePacks.find((pack) => pack.packName === candidate.pack.name);
      if (mode === "upgrade") {
        if (existingEntry === undefined) throw new PackNotInstalledError(candidate.pack.name);
        if (
          options?.mode === "higher-only" &&
          Bun.semver.order(candidate.pack.version, existingEntry.packVersion) <= 0
        ) {
          return { status: "unchanged" as const, version: existingEntry.packVersion };
        }
        if (
          options?.selectedFrom !== undefined &&
          !isDeepStrictEqual(existingEntry.updateSource, options.selectedFrom ?? undefined)
        ) {
          throw new PackUpdateSourceChangedError(candidate.pack.name);
        }
      }
      const storageKey = candidate.pack.name;
      if (existingEntry === undefined) await assertPackLocatorAvailable(rootPath, storageKey);

      const stagingPath = join(rootPath, "staging", crypto.randomUUID());
      try {
        const artifactDigest = await writeSnapshotFromCandidate(stagingPath, candidate);
        const sealedSnapshot = { snapshotPath: stagingPath, artifactDigest };

        if (existingEntry?.artifactDigest === artifactDigest) {
          await rm(stagingPath, { recursive: true, force: true });
          await replaceCurrentPackLocator(rootPath, existingEntry);
          const correctSource =
            mode === "upgrade" &&
            options?.mode === "explicit" &&
            source !== undefined &&
            !isDeepStrictEqual(existingEntry.updateSource, source);
          let nextGeneration = generation;
          let cleanupPending = false;
          if (correctSource) {
            nextGeneration = generation + 1;
            const updatedPacks = withPackEntry(
              activePacks,
              { ...existingEntry, updateSource: source },
              true,
            );
            repository.commitPackUpdateSource(existingEntry.packName, source, {
              generation: nextGeneration,
              effectiveRevision,
            });
            cleanupPending = !(await syncBackupManifest(rootPath, {
              generation: nextGeneration,
              effectiveRevision,
              packs: updatedPacks,
            }));
          }
          return {
            generation: nextGeneration,
            effectiveRevision,
            delta: diffEffectivePractices([], []),
            diagnostics,
            cleanupPending,
            artifactDigest,
            packRoot: currentPackRoot(rootPath, storageKey),
            idempotent: !correctSource,
          };
        }
        if (mode === "install" && existingEntry !== undefined) {
          throw new UpgradeRequiredError(
            candidate.pack.name,
            existingEntry.artifactDigest,
            artifactDigest,
          );
        }

        const previousPackPracticeIds =
          mode === "upgrade" ? repository.readPracticeIdsForPack(candidate.pack.name) : [];
        const affectedPracticeIds = [
          ...new Set([
            ...candidate.sources.map(({ practiceId }) => practiceId),
            ...previousPackPracticeIds,
          ]),
        ].sort(compareCodeUnits);
        const existingPractices =
          metadata === undefined
            ? []
            : repository.materializeEffectivePracticesByIds(metadata, affectedPracticeIds);

        const entry = entryForCandidate(
          candidate,
          artifactDigest,
          source ?? existingEntry?.updateSource,
        );
        const reconciled = reconcileEffectivePractices(
          activeSources(existingPractices),
          candidate,
          mode === "upgrade" ? candidate.pack.name : undefined,
        );
        const advances = reconciled.advancesEffectiveRevision;
        const targetGeneration = generation + 1;
        const targetRevision = advances ? effectiveRevision + 1 : effectiveRevision;
        const targetPacks = withPackEntry(activePacks, entry, mode === "upgrade");

        const promotion = await promoteArtifact(rootPath, entry.storageKey, sealedSnapshot, {
          replaceCorruptTarget: {
            activeReferences: activePacks.map((pack) => ({
              storageKey: pack.storageKey,
              artifactDigest: pack.artifactDigest,
            })),
          },
        });
        if (!promotion.stagedSnapshotConsumed) {
          await rm(stagingPath, { recursive: true, force: true });
        }
        repository.applyIncrementalDerivedState({
          generation: targetGeneration,
          effectiveRevision: targetRevision,
          activePacks: targetPacks,
          effectivePractices: reconciled.effectivePractices,
          affectedPracticeIds,
          activePackMutation: { kind: "upsert", entry },
          revisionLogDelta: advances ? reconciled.delta : undefined,
        });

        await replaceCurrentPackLocator(rootPath, entry);

        let cleanupPending = !(await syncBackupManifest(rootPath, {
          generation: targetGeneration,
          effectiveRevision: targetRevision,
          packs: targetPacks,
        }));
        if (!cleanupPending && mode === "upgrade" && existingEntry !== undefined) {
          try {
            await rm(artifactPath(rootPath, entry.storageKey, existingEntry.artifactDigest), {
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
          diagnostics,
          cleanupPending,
          artifactDigest,
          packRoot: currentPackRoot(rootPath, entry.storageKey),
          idempotent: false,
        };
      } catch (error) {
        await rm(stagingPath, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      }
    },
  );
}
