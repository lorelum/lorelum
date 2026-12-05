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
import {
  artifactPath,
  promoteArtifact,
  sealSnapshot,
  type SealedSnapshot,
} from "../storage/artifacts/artifact-store";
import {
  assertPackLocatorAvailable,
  currentPackRoot,
  syncCurrentPackLocators,
} from "../storage/artifacts/current-locator";
import { createProjection, type SnapshotProjection } from "../storage/artifacts/projection";
import { writeSnapshotFromCandidate } from "../storage/artifacts/snapshot-writer";
import {
  clearOperationJournal,
  createOperationJournalRecord,
  writeOperationJournal,
} from "../storage/journal/operation-journal";
import {
  storageKeyFor,
  writeManifest,
  type InstalledPackManifestEntry,
  type InstalledPacksManifest,
} from "../storage/manifest/manifest-store";
import { parsePackUpdateSource } from "../storage/manifest/update-source";

import {
  UpgradeRequiredError,
  PackNotInstalledError,
  PackUpdateSourceChangedError,
} from "./errors";
import { nextStoreCounter } from "./counters";
import { activeSources, deliverRevisionNotifications, withStoreMutation } from "./mutation";
import type { MutationMetricsObserver } from "../storage/sqlite/mutation-metrics";
import type {
  EffectiveRevisionHook,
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
  storageKey: string,
  updateSource: InstalledPackManifestEntry["updateSource"],
): InstalledPackManifestEntry {
  return Object.freeze({
    packName: candidate.pack.name,
    packVersion: candidate.pack.version,
    artifactDigest,
    storageKey,
    ...(updateSource === undefined ? {} : { updateSource }),
    installedAt: new Date().toISOString(),
  });
}

function withPackEntry(
  manifest: InstalledPacksManifest,
  entry: InstalledPackManifestEntry,
  replace: boolean,
  generation: number,
  effectiveRevision: number,
): InstalledPacksManifest {
  const packs = replace
    ? manifest.packs.map((pack) => (pack.packName === entry.packName ? entry : pack))
    : [...manifest.packs, entry];
  return Object.freeze({
    schemaVersion: manifest.schemaVersion,
    generation,
    effectiveRevision,
    packs: Object.freeze([...packs].sort((l, r) => compareCodeUnits(l.packName, r.packName))),
  });
}

/** SQLite already committed; a leftover journal is retryable cleanup. */
async function clearCommittedJournal(rootPath: string, operationId: string): Promise<boolean> {
  try {
    await clearOperationJournal(rootPath, operationId);
    return true;
  } catch {
    return false;
  }
}

type MutationArguments = [
  rootPath: string,
  candidate: PackCandidate,
  mode: "install" | "upgrade",
  hook: EffectiveRevisionHook | undefined,
  diagnostics?: readonly ValidationIssue[],
  metrics?: MutationMetricsObserver,
];

export function installOrUpgrade(
  ...args: [...MutationArguments, options?: UpgradeOptions]
): Promise<InstallResult>;
export function installOrUpgrade(
  ...args: [...MutationArguments, options?: UpgradeOptions | HigherOnlyUpgradeOptions]
): Promise<InstallResult | UnchangedPackVersion>;
export async function installOrUpgrade(
  rootPath: string,
  candidate: PackCandidate,
  mode: "install" | "upgrade",
  hook: EffectiveRevisionHook | undefined,
  diagnostics: readonly ValidationIssue[] = [],
  metrics?: MutationMetricsObserver,
  options?: UpgradeOptions | HigherOnlyUpgradeOptions,
): Promise<InstallResult | UnchangedPackVersion> {
  if (!isPortablePackName(candidate.pack.name)) {
    throw new PackValidationError(
      buildReport([issue("error", "format", "pack.name", "Pack name is not portable.")]),
    );
  }
  const source =
    options === undefined ? undefined : parsePackUpdateSource(options.source, rootPath);
  let notify = false;
  const committed = await withStoreMutation(
    rootPath,
    async ({ repository, recovery }) => {
      // `recovery.manifest` is the converged, tuple-validated manifest (fresh
      // store → empty manifest), so install never re-reads or re-guesses it.
      const active = recovery.manifest;
      const existingEntry = active.packs.find((pack) => pack.packName === candidate.pack.name);
      if (mode === "upgrade") {
        if (existingEntry === undefined) throw new PackNotInstalledError(candidate.pack.name);
        if (
          options?.mode === "higher-only" &&
          Bun.semver.order(candidate.pack.version, existingEntry.packVersion) <= 0
        ) {
          return Object.freeze({
            status: "unchanged" as const,
            version: existingEntry.packVersion,
          });
        }
        if (
          options?.selectedFrom !== undefined &&
          !isDeepStrictEqual(existingEntry.updateSource, options.selectedFrom ?? undefined)
        ) {
          throw new PackUpdateSourceChangedError(candidate.pack.name);
        }
      }
      const storageKey = storageKeyFor(active.schemaVersion, candidate.pack.name);
      if (existingEntry === undefined) await assertPackLocatorAvailable(rootPath, storageKey);

      // Stage the immutable snapshot and compute its artifact digest before any
      // manifest or SQLite state changes. The staging dir is cleaned up on
      // every non-success path.
      const stagingPath = join(rootPath, "staging", crypto.randomUUID());
      try {
        await writeSnapshotFromCandidate(stagingPath, candidate);
        const projection: SnapshotProjection = createProjection(
          candidate.pack,
          candidate.sources,
          candidate.decisions,
        );
        const sealedSnapshot: SealedSnapshot = await sealSnapshot(stagingPath, projection);
        const { artifactDigest } = sealedSnapshot;

        if (existingEntry?.artifactDigest === artifactDigest) {
          await rm(stagingPath, { recursive: true, force: true });
          const correctSource =
            mode === "upgrade" &&
            options?.mode === "explicit" &&
            source !== undefined &&
            !isDeepStrictEqual(existingEntry.updateSource, source);
          let generation = active.generation;
          let cleanupPending = false;
          if (correctSource) {
            generation = nextStoreCounter(generation, "generation");
            const target = withPackEntry(
              active,
              { ...existingEntry, updateSource: source },
              true,
              generation,
              active.effectiveRevision,
            );
            const journal = createOperationJournalRecord("upgrade", active, target);
            await writeOperationJournal(rootPath, journal);
            await writeManifest(rootPath, target);
            repository.commitPackMetadata(target);
            cleanupPending = !(await clearCommittedJournal(rootPath, journal.operationId));
          }
          return Object.freeze({
            generation,
            effectiveRevision: active.effectiveRevision,
            delta: diffEffectivePractices([], []),
            diagnostics,
            cleanupPending,
            artifactDigest,
            packRoot: currentPackRoot(rootPath, storageKey),
            idempotent: !correctSource,
          });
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
        const effectivePractices =
          recovery.metadata === undefined
            ? []
            : repository.materializeEffectivePracticesByIds(recovery.metadata, affectedPracticeIds);
        if (metrics !== undefined) {
          metrics.recordRead("effective_practices", effectivePractices.length);
          const sourceRows = effectivePractices.reduce(
            (count, practice) => count + practice.sources.length,
            0,
          );
          metrics.recordRead("practice_sources", sourceRows);
          metrics.recordMaterialization(effectivePractices.length, sourceRows);
          if (mode === "upgrade") {
            metrics.recordRead("practice_sources", previousPackPracticeIds.length);
          }
        }

        const entry = entryForCandidate(
          candidate,
          artifactDigest,
          storageKey,
          source ?? existingEntry?.updateSource,
        );
        const targetGeneration = nextStoreCounter(active.generation, "generation");
        const reconciled = reconcileEffectivePractices(
          activeSources(effectivePractices),
          candidate,
          mode === "upgrade" ? candidate.pack.name : undefined,
        );
        const targetManifest = withPackEntry(
          active,
          entry,
          mode === "upgrade",
          targetGeneration,
          reconciled.advancesEffectiveRevision
            ? nextStoreCounter(active.effectiveRevision, "effectiveRevision")
            : active.effectiveRevision,
        );
        const advances = reconciled.advancesEffectiveRevision;
        const journal = createOperationJournalRecord(mode, active, targetManifest);
        await writeOperationJournal(rootPath, journal);

        const promotion = await promoteArtifact(rootPath, entry.storageKey, sealedSnapshot, {
          replaceCorruptTarget: {
            activeReferences: active.packs.map((pack) => ({
              storageKey: pack.storageKey,
              artifactDigest: pack.artifactDigest,
            })),
          },
        });
        if (!promotion.stagedSnapshotConsumed) {
          await rm(stagingPath, { recursive: true, force: true });
        }
        await writeManifest(rootPath, targetManifest);
        await syncCurrentPackLocators(rootPath, targetManifest);
        repository.applyIncrementalDerivedState(
          {
            generation: targetManifest.generation,
            effectiveRevision: targetManifest.effectiveRevision,
            activePacks: targetManifest.packs,
            effectivePractices: reconciled.effectivePractices,
            affectedPracticeIds,
            activePackMutation: { kind: "upsert", entry },
            revisionNotification:
              advances && hook !== undefined ? { delta: reconciled.delta } : undefined,
            revisionLogDelta: advances ? reconciled.delta : undefined,
          },
          metrics,
        );

        let cleanupPending = !(await clearCommittedJournal(rootPath, journal.operationId));
        // Only the replaced digest is now unreferenced. A failed GC never undoes the commit.
        if (mode === "upgrade" && existingEntry !== undefined) {
          try {
            await rm(artifactPath(rootPath, entry.storageKey, existingEntry.artifactDigest), {
              recursive: true,
              force: true,
            });
          } catch {
            cleanupPending = true;
          }
        }
        notify = true;
        return Object.freeze({
          generation: targetManifest.generation,
          effectiveRevision: targetManifest.effectiveRevision,
          delta: reconciled.delta,
          diagnostics,
          cleanupPending,
          artifactDigest,
          packRoot: currentPackRoot(rootPath, entry.storageKey),
          idempotent: false,
        });
      } catch (error) {
        await rm(stagingPath, { recursive: true, force: true });
        throw error;
      }
    },
    { metrics },
  );
  if ("status" in committed || !notify) return committed;
  const notificationPending = await deliverRevisionNotifications(
    rootPath,
    hook,
    committed.effectiveRevision,
  );
  return Object.freeze({ ...committed, notificationPending });
}
