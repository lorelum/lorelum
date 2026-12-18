import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { ID_REGEX } from "@lorelum/format/primitives";

import type { LocalStoreRepository } from "../../persistence/repositories/local-store";
import { revisionDeltaPracticeIds, type EffectivePractice, type RevisionDelta } from "../model";
import { toInstalledPackDetails, type InstalledPackDetails } from "../model/pack-details";
import { currentPackRoot, ensureCurrentPackLocators } from "../storage/artifacts/current-locator";
import {
  LocalStoreStorageError,
  SqliteStateError,
  StoreBusyError,
  StoreRecoveryRequiredError,
} from "../storage/errors";
import {
  tryReadManifest,
  type InstalledPackManifestEntry,
} from "../storage/manifest/manifest-store";
import { usablePackUpdateSource } from "../storage/manifest/update-source";
import { openLocalStoreRepositoryReadonly } from "../storage/sqlite/database";
import type {
  PackPracticeRow,
  StoreMetadataSnapshot,
  StoredTriggeredPractice,
} from "../storage/sqlite/snapshot-reader";
import { InvalidPracticeIdError, StoreSnapshotChangedError } from "./errors";
import { withStoreMutation } from "./mutation";
import type { InstalledPackVersion } from "./types";

export interface ColdOpenResult {
  readonly generation: number;
  readonly effectiveRevision: number;
  readonly packs: readonly {
    readonly name: string;
    readonly version: string;
    readonly packRoot: string;
  }[];
  readonly effectivePractices: readonly EffectivePractice[];
}

export interface EffectivePracticeSourceLocator {
  readonly packName: string;
  readonly sourcePath: string;
  readonly packRoot: string;
}

export interface EffectivePracticeWithPackRoots {
  readonly effectivePractice: EffectivePractice;
  readonly sources: readonly EffectivePracticeSourceLocator[];
}

export interface StoreSnapshotIdentity {
  readonly rootBinding: string;
  readonly generation: number;
  readonly effectiveRevision: number;
  readonly manifestDigest: string;
}

export interface EffectivePracticeSnapshot {
  readonly identity: StoreSnapshotIdentity;
  readonly practices: readonly EffectivePractice[];
}

export interface EffectivePracticeChange {
  readonly revision: number;
  readonly delta: RevisionDelta;
}

export interface EffectivePracticeChangeSnapshot {
  readonly identity: StoreSnapshotIdentity;
  readonly deltas: readonly EffectivePracticeChange[];
  readonly currentPractices: readonly EffectivePractice[];
}

export interface InstalledPackCatalogEntry {
  readonly name: string;
  readonly version: string;
  readonly packRoot: string;
  readonly practiceCount: number;
}

export interface InstalledPackCatalogResult {
  readonly generation: number;
  readonly effectiveRevision: number;
  readonly packs: readonly InstalledPackCatalogEntry[];
}

export interface InstalledPackPracticesResult {
  readonly generation: number;
  readonly effectiveRevision: number;
  readonly pack: { readonly name: string; readonly version: string; readonly packRoot: string };
  readonly practices: readonly PackPracticeRow[];
}

function translateStoreErrors(error: unknown): never {
  if (error instanceof StoreRecoveryRequiredError || error instanceof StoreBusyError) throw error;
  if (error instanceof SqliteStateError) {
    throw new StoreRecoveryRequiredError(`SQLite is missing or corrupt: ${error.message}`, error);
  }
  if (error instanceof LocalStoreStorageError) {
    throw new StoreRecoveryRequiredError(error.message, error);
  }
  throw error;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function resolvedRootBinding(rootPath: string): Promise<string> {
  const canonical = await realpath(rootPath).catch(() => resolve(rootPath));
  return sha256(canonical);
}

function computeManifestDigest(
  generation: number,
  effectiveRevision: number,
  packs: readonly InstalledPackManifestEntry[],
): string {
  const hash = createHash("sha256");
  hash.update(`v2:${generation}:${effectiveRevision}`);
  for (const pack of packs) {
    hash.update(`\0${pack.packName}@${pack.packVersion}:${pack.artifactDigest}`);
  }
  return hash.digest("hex");
}

function buildIdentity(
  rootBinding: string,
  metadata: StoreMetadataSnapshot | undefined,
  packs: readonly InstalledPackManifestEntry[],
): StoreSnapshotIdentity {
  const generation = metadata?.generation ?? 0;
  const effectiveRevision = metadata?.effectiveRevision ?? 0;
  return {
    rootBinding,
    generation,
    effectiveRevision,
    manifestDigest: computeManifestDigest(generation, effectiveRevision, packs),
  };
}

function identitiesEqual(left: StoreSnapshotIdentity, right: StoreSnapshotIdentity): boolean {
  return (
    left.rootBinding === right.rootBinding &&
    left.generation === right.generation &&
    left.effectiveRevision === right.effectiveRevision &&
    left.manifestDigest === right.manifestDigest
  );
}

/**
 * Run one lock-free SQLite WAL read transaction against an existing Store.
 * Only when `store.sqlite` is absent (cold empty store) does it inspect the
 * backup manifest to detect a deleted database that requires `reindex`.
 */
async function withReadonlyRepository<T>(
  rootPath: string,
  read: (repository: LocalStoreRepository) => T,
  empty: T,
): Promise<T> {
  let repository: LocalStoreRepository | undefined;
  try {
    repository = await openLocalStoreRepositoryReadonly(rootPath);
    if (repository === undefined) {
      const backup = await tryReadManifest(rootPath);
      if (backup !== undefined && backup.packs.length > 0) {
        throw new StoreRecoveryRequiredError(
          "LocalStore database is missing while installed Packs exist; run reindex to rebuild.",
        );
      }
      return empty;
    }
    return repository.transaction(() => read(repository!));
  } catch (error) {
    return translateStoreErrors(error);
  } finally {
    repository?.close();
  }
}

export async function openLocalStore(rootPath: string): Promise<ColdOpenResult> {
  for (let attempt = 0; attempt < 2; attempt++) {
    // eslint-disable-next-line no-await-in-loop -- bounded single retry when a concurrent mutation advances locators
    const result = await withReadonlyRepository(
      rootPath,
      (repository) => {
        const snapshot = repository.readLocalStoreSnapshot();
        if (snapshot === undefined) {
          return {
            generation: 0,
            effectiveRevision: 0,
            activePacks: [] as readonly InstalledPackManifestEntry[],
            effectivePractices: [] as readonly EffectivePractice[],
          };
        }
        return {
          generation: snapshot.metadata.generation,
          effectiveRevision: snapshot.metadata.effectiveRevision,
          activePacks: snapshot.activePacks,
          effectivePractices: snapshot.effectivePractices,
        };
      },
      {
        generation: 0,
        effectiveRevision: 0,
        activePacks: [] as readonly InstalledPackManifestEntry[],
        effectivePractices: [] as readonly EffectivePractice[],
      },
    );
    if (result.activePacks.length > 0) {
      // eslint-disable-next-line no-await-in-loop -- verify/repair locators against SQLite
      const status = await ensureCurrentPackLocators(rootPath, result.activePacks);
      if (status === "stale" && attempt === 0) continue;
    }
    return {
      generation: result.generation,
      effectiveRevision: result.effectiveRevision,
      packs: result.activePacks.map((entry) => ({
        name: entry.packName,
        version: entry.packVersion,
        packRoot: currentPackRoot(rootPath, entry.storageKey),
      })),
      effectivePractices: result.effectivePractices,
    };
  }
  throw new StoreRecoveryRequiredError("LocalStore changed repeatedly while opening");
}

/** Fast SQLite-only catalog read for `lore list` (zero Practice body materialization). */
export async function readInstalledPackCatalog(
  rootPath: string,
): Promise<InstalledPackCatalogResult> {
  return withReadonlyRepository(
    rootPath,
    (repository) => {
      const metadata = repository.readStoreMetadata();
      if (metadata === undefined) return { generation: 0, effectiveRevision: 0, packs: [] };
      const packs = repository.readActivePackEntries();
      const counts = repository.readPackPracticeCounts();
      return {
        generation: metadata.generation,
        effectiveRevision: metadata.effectiveRevision,
        packs: packs.map((entry) => ({
          name: entry.packName,
          version: entry.packVersion,
          packRoot: currentPackRoot(rootPath, entry.storageKey),
          practiceCount: counts.get(entry.packName) ?? 0,
        })),
      };
    },
    { generation: 0, effectiveRevision: 0, packs: [] },
  );
}

/** Fast SQLite-only Pack metadata read for `lore list --details` & SessionStart hooks. */
export async function readInstalledPackDetails(rootPath: string): Promise<{
  readonly generation: number;
  readonly effectiveRevision: number;
  readonly packs: readonly InstalledPackDetails[];
}> {
  return withReadonlyRepository(
    rootPath,
    (repository) => {
      const metadata = repository.readStoreMetadata();
      if (metadata === undefined) return { generation: 0, effectiveRevision: 0, packs: [] };
      const entries = repository.readActivePackEntries();
      const packs = entries.map((entry) =>
        toInstalledPackDetails({
          name: entry.packName,
          version: entry.packVersion,
          ...(entry.description === undefined ? {} : { description: entry.description }),
          ...(entry.appliesTo === undefined ? {} : { applies_to: entry.appliesTo }),
          packRoot: currentPackRoot(rootPath, entry.storageKey),
          ...(entry.updateSource === undefined
            ? {}
            : { updateSource: usablePackUpdateSource(entry.updateSource) }),
        }),
      );
      return {
        generation: metadata.generation,
        effectiveRevision: metadata.effectiveRevision,
        packs,
      };
    },
    { generation: 0, effectiveRevision: 0, packs: [] },
  );
}

/** Fast SQLite-only single-Pack Practice listing for `lore list <pack>`. */
export async function readInstalledPackPractices(
  rootPath: string,
  packName: string,
): Promise<InstalledPackPracticesResult | undefined> {
  return withReadonlyRepository(
    rootPath,
    (repository) => {
      const metadata = repository.readStoreMetadata();
      if (metadata === undefined) return undefined;
      const entry = repository.readActivePackEntries().find((p) => p.packName === packName);
      if (entry === undefined) return undefined;
      return {
        generation: metadata.generation,
        effectiveRevision: metadata.effectiveRevision,
        pack: {
          name: entry.packName,
          version: entry.packVersion,
          packRoot: currentPackRoot(rootPath, entry.storageKey),
        },
        practices: repository.readPackPracticeSummaries(packName),
      };
    },
    undefined,
  );
}

export interface StoredTriggeredPracticesSnapshot {
  readonly identity: StoreSnapshotIdentity;
  readonly practices: readonly StoredTriggeredPractice[];
}

/** Fast SQLite-only read of Practices declaring deterministic triggers (zero body materialization). */
export async function readTriggeredPractices(
  rootPath: string,
): Promise<readonly StoredTriggeredPractice[]> {
  return withReadonlyRepository(
    rootPath,
    (repository) => {
      const metadata = repository.readStoreMetadata();
      if (metadata === undefined) return [];
      return repository.readTriggeredPractices();
    },
    [],
  );
}

/** Single-transaction read of triggered Practice metadata together with its Store snapshot identity. */
export async function readTriggeredPracticesSnapshot(
  rootPath: string,
): Promise<StoredTriggeredPracticesSnapshot> {
  const [rootBinding, state] = await Promise.all([
    resolvedRootBinding(rootPath),
    withReadonlyRepository(
      rootPath,
      (repository) => {
        const metadata = repository.readStoreMetadata();
        if (metadata === undefined) {
          return { metadata: undefined, packs: [] as const, practices: [] as const };
        }
        return {
          metadata,
          packs: repository.readActivePackEntries(),
          practices: repository.readTriggeredPractices(),
        };
      },
      { metadata: undefined, packs: [] as const, practices: [] as const },
    ),
  ]);
  return {
    identity: buildIdentity(rootBinding, state.metadata, state.packs),
    practices: state.practices,
  };
}

export type { StoredTriggeredPractice };

export async function readInstalledPackVersions(
  rootPath: string,
): Promise<readonly InstalledPackVersion[]> {
  return withReadonlyRepository(
    rootPath,
    (repository) => {
      const metadata = repository.readStoreMetadata();
      if (metadata === undefined) return [];
      return repository.readActivePackEntries().map((entry) => ({
        name: entry.packName,
        version: entry.packVersion,
        ...(entry.updateSource === undefined
          ? {}
          : { updateSource: usablePackUpdateSource(entry.updateSource) }),
      }));
    },
    [],
  );
}

export async function readEffectivePractices(
  rootPath: string,
): Promise<readonly EffectivePractice[]> {
  return withReadonlyRepository(
    rootPath,
    (repository) => {
      const metadata = repository.readStoreMetadata();
      if (metadata === undefined) return [];
      return repository.materializeEffectivePractices(metadata);
    },
    [],
  );
}

export async function readSnapshotIdentity(rootPath: string): Promise<StoreSnapshotIdentity> {
  const [rootBinding, state] = await Promise.all([
    resolvedRootBinding(rootPath),
    withReadonlyRepository(
      rootPath,
      (repository) => {
        const metadata = repository.readStoreMetadata();
        if (metadata === undefined) return { metadata: undefined, packs: [] as const };
        return { metadata, packs: repository.readActivePackEntries() };
      },
      { metadata: undefined, packs: [] as const },
    ),
  ]);
  return buildIdentity(rootBinding, state.metadata, state.packs);
}

export async function withSnapshotFence<T>(
  rootPath: string,
  expected: StoreSnapshotIdentity,
  publish: () => Promise<T>,
): Promise<T> {
  return withStoreMutation(rootPath, async ({ metadata, activePacks }) => {
    const current = buildIdentity(await resolvedRootBinding(rootPath), metadata, activePacks);
    if (!identitiesEqual(current, expected)) throw new StoreSnapshotChangedError();
    return publish();
  });
}

export async function readEffectivePracticeSnapshot(
  rootPath: string,
): Promise<EffectivePracticeSnapshot> {
  const [rootBinding, state] = await Promise.all([
    resolvedRootBinding(rootPath),
    withReadonlyRepository(
      rootPath,
      (repository) => {
        const snapshot = repository.readLocalStoreSnapshot();
        if (snapshot === undefined) {
          return { metadata: undefined, packs: [] as const, practices: [] as const };
        }
        return {
          metadata: snapshot.metadata,
          packs: snapshot.activePacks,
          practices: snapshot.effectivePractices,
        };
      },
      { metadata: undefined, packs: [] as const, practices: [] as const },
    ),
  ]);
  return {
    identity: buildIdentity(rootBinding, state.metadata, state.packs),
    practices: state.practices,
  };
}

export async function readEffectivePracticeChanges(
  rootPath: string,
  afterEffectiveRevision: number,
): Promise<EffectivePracticeChangeSnapshot | undefined> {
  if (!Number.isSafeInteger(afterEffectiveRevision) || afterEffectiveRevision < 0) {
    throw new StoreSnapshotChangedError();
  }
  const [rootBinding, state] = await Promise.all([
    resolvedRootBinding(rootPath),
    withReadonlyRepository(
      rootPath,
      (repository) => {
        const metadata = repository.readStoreMetadata();
        if (metadata === undefined) {
          return {
            metadata: undefined,
            packs: [] as const,
            deltas: [] as readonly EffectivePracticeChange[],
            currentPractices: [] as readonly EffectivePractice[],
          };
        }
        if (afterEffectiveRevision > metadata.effectiveRevision) return undefined;
        let entries: readonly EffectivePracticeChange[];
        try {
          entries = repository.readEffectiveRevisionLog(afterEffectiveRevision);
        } catch (error) {
          if (error instanceof SqliteStateError) return undefined;
          throw error;
        }
        let expected = afterEffectiveRevision + 1;
        for (const entry of entries) {
          if (entry.revision !== expected) return undefined;
          expected += 1;
        }
        if (expected !== metadata.effectiveRevision + 1) return undefined;
        const packs = repository.readActivePackEntries();
        const currentPractices = repository.materializeEffectivePracticesByIds(
          metadata,
          revisionDeltaPracticeIds(entries.map((entry) => entry.delta)),
        );
        return { metadata, packs, deltas: entries, currentPractices };
      },
      {
        metadata: undefined,
        packs: [] as const,
        deltas: [] as readonly EffectivePracticeChange[],
        currentPractices: [] as readonly EffectivePractice[],
      },
    ),
  ]);
  if (state === undefined) return undefined;
  return {
    identity: buildIdentity(rootBinding, state.metadata, state.packs),
    deltas: state.deltas,
    currentPractices: state.currentPractices,
  };
}

export async function readEffectivePracticesAtSnapshot(
  rootPath: string,
  expected: StoreSnapshotIdentity,
  ids: readonly string[],
): Promise<readonly EffectivePractice[]> {
  const [rootBinding, state] = await Promise.all([
    resolvedRootBinding(rootPath),
    withReadonlyRepository(
      rootPath,
      (repository) => {
        const metadata = repository.readStoreMetadata();
        if (metadata === undefined) {
          return { metadata: undefined, packs: [] as const, practices: [] as const };
        }
        const packs = repository.readActivePackEntries();
        const practices = repository.materializeEffectivePracticesByIds(metadata, ids);
        return { metadata, packs, practices };
      },
      { metadata: undefined, packs: [] as const, practices: [] as const },
    ),
  ]);
  const actual = buildIdentity(rootBinding, state.metadata, state.packs);
  if (!identitiesEqual(actual, expected)) throw new StoreSnapshotChangedError();
  return state.practices;
}

export async function getEffectivePractice(
  rootPath: string,
  practiceId: string,
): Promise<EffectivePractice | undefined> {
  if (!ID_REGEX.test(practiceId)) throw new InvalidPracticeIdError();
  return withReadonlyRepository(
    rootPath,
    (repository) => {
      const metadata = repository.readStoreMetadata();
      if (metadata === undefined) return undefined;
      return repository.readPractice(metadata, practiceId);
    },
    undefined,
  );
}

/** Single-open point read with verified source-scoped `packs/<packName>/current` locators. */
export async function getEffectivePracticeWithPackRoots(
  rootPath: string,
  practiceId: string,
  hooks?: { readonly afterSnapshot?: () => Promise<void> },
): Promise<EffectivePracticeWithPackRoots | undefined> {
  if (!ID_REGEX.test(practiceId)) throw new InvalidPracticeIdError();
  for (let attempt = 0; attempt < 2; attempt++) {
    // eslint-disable-next-line no-await-in-loop -- bounded single retry on concurrent artifact replacement
    const found = await withReadonlyRepository(
      rootPath,
      (repository) => {
        const metadata = repository.readStoreMetadata();
        if (metadata === undefined) return undefined;
        const effectivePractice = repository.readPractice(metadata, practiceId);
        if (effectivePractice === undefined) return undefined;
        const activePacks = repository.readActivePackEntries();
        const byName = new Map(activePacks.map((entry) => [entry.packName, entry]));
        const packEntries: InstalledPackManifestEntry[] = [];
        for (const source of effectivePractice.sources) {
          const entry = byName.get(source.packName);
          if (entry === undefined) {
            throw new StoreRecoveryRequiredError(
              `Active Pack entry missing for source ${source.packName}`,
            );
          }
          packEntries.push(entry);
        }
        return { effectivePractice, packEntries };
      },
      undefined,
    );
    if (found === undefined) return undefined;
    // eslint-disable-next-line no-await-in-loop -- optional test seam before locator sync
    if (hooks?.afterSnapshot !== undefined) await hooks.afterSnapshot();
    try {
      // eslint-disable-next-line no-await-in-loop -- verify/repair current symlinks without clobbering concurrent upgrades
      const status = await ensureCurrentPackLocators(rootPath, found.packEntries);
      if (status === "stale" && attempt === 0) continue;
      const byName = new Map(found.packEntries.map((entry) => [entry.packName, entry]));
      const sources: EffectivePracticeSourceLocator[] = found.effectivePractice.sources.map(
        (source) => ({
          packName: source.packName,
          sourcePath: source.sourcePath,
          packRoot: currentPackRoot(rootPath, byName.get(source.packName)!.storageKey),
        }),
      );
      return { effectivePractice: found.effectivePractice, sources };
    } catch (error) {
      if (attempt === 0 && error instanceof StoreRecoveryRequiredError) continue;
      throw error;
    }
  }
  return undefined;
}
