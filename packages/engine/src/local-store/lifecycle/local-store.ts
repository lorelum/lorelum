import { resolveLorelumPaths } from "@lorelum/config";
import type { ValidationIssue } from "@lorelum/format";

import type { EffectivePractice, PackCandidate, RevisionDelta } from "../model";
import type { InstalledPackDetails } from "../model/pack-details";
import { installOrUpgrade } from "./install";
import {
  getEffectivePractice,
  getEffectivePracticeWithPackRoots,
  openLocalStore,
  readEffectivePracticeChanges,
  readEffectivePracticeSnapshot,
  readEffectivePractices as readEffectivePracticesFromStore,
  readEffectivePracticesAtSnapshot,
  readInstalledPackCatalog,
  readInstalledPackDetails,
  readInstalledPackPractices,
  readInstalledPackVersions,
  readSnapshotIdentity,
  readTriggeredPractices as readTriggeredPracticesFromStore,
  readTriggeredPracticesSnapshot as readTriggeredPracticesSnapshotFromStore,
  withSnapshotFence,
  type EffectivePracticeChangeSnapshot,
  type EffectivePracticeSnapshot,
  type EffectivePracticeSourceLocator,
  type EffectivePracticeWithPackRoots,
  type InstalledPackCatalogEntry,
  type InstalledPackCatalogResult,
  type InstalledPackPracticesResult,
  type StoreSnapshotIdentity,
  type StoredTriggeredPractice,
  type StoredTriggeredPracticesSnapshot,
} from "./open";
import { reindexStore } from "./reindex";
import type {
  HigherOnlyUpgradeOptions,
  InstallOptions,
  InstallResult,
  InstalledPackVersion,
  ReindexResult,
  UnchangedPackVersion,
  UninstallResult,
  UpgradeOptions,
} from "./types";
import { uninstallPack } from "./uninstall";

export interface StorageRoot {
  readonly rootPath: string;
}

export function defaultStorageRoot(): StorageRoot {
  return { rootPath: resolveLorelumPaths().rootDirectory };
}

export interface OpenResult {
  readonly generation: number;
  readonly effectiveRevision: number;
  readonly packs: readonly InstalledPackSummary[];
  readonly effectivePractices: readonly EffectivePractice[];
}

export interface InstalledPackSummary {
  readonly name: string;
  readonly version: string;
  readonly packRoot: string;
}

export interface InstalledPackDetailsResult {
  readonly generation: number;
  readonly effectiveRevision: number;
  readonly packs: readonly InstalledPackDetails[];
}

export interface LocalStore {
  getEffectivePractice(
    root: StorageRoot,
    practiceId: string,
  ): Promise<EffectivePractice | undefined>;
  getEffectivePracticeWithPackRoots(
    root: StorageRoot,
    practiceId: string,
  ): Promise<EffectivePracticeWithPackRoots | undefined>;
  open(root: StorageRoot): Promise<OpenResult>;
  readInstalledPackCatalog(root: StorageRoot): Promise<InstalledPackCatalogResult>;
  readInstalledPackDetails(root: StorageRoot): Promise<InstalledPackDetailsResult>;
  readInstalledPackPractices(
    root: StorageRoot,
    packName: string,
  ): Promise<InstalledPackPracticesResult | undefined>;
  readInstalledPackVersions(root: StorageRoot): Promise<readonly InstalledPackVersion[]>;
  install(
    root: StorageRoot,
    candidate: PackCandidate,
    diagnostics?: readonly ValidationIssue[],
    options?: InstallOptions,
  ): Promise<InstallResult>;
  upgrade(
    root: StorageRoot,
    candidate: PackCandidate,
    diagnostics?: readonly ValidationIssue[],
    options?: UpgradeOptions,
  ): Promise<InstallResult>;
  upgrade(
    root: StorageRoot,
    candidate: PackCandidate,
    diagnostics: readonly ValidationIssue[] | undefined,
    options: HigherOnlyUpgradeOptions,
  ): Promise<InstallResult | UnchangedPackVersion>;
  uninstall(root: StorageRoot, packName: string): Promise<UninstallResult>;
  reindex(root: StorageRoot): Promise<ReindexResult>;
  readEffectivePractices(root: StorageRoot): Promise<readonly EffectivePractice[]>;
  readTriggeredPractices(root: StorageRoot): Promise<readonly StoredTriggeredPractice[]>;
  readTriggeredPracticesSnapshot(root: StorageRoot): Promise<StoredTriggeredPracticesSnapshot>;
  readSnapshotIdentity(root: StorageRoot): Promise<StoreSnapshotIdentity>;
  readEffectivePracticeSnapshot(root: StorageRoot): Promise<EffectivePracticeSnapshot>;
  readEffectivePracticeChanges(
    root: StorageRoot,
    afterEffectiveRevision: number,
  ): Promise<EffectivePracticeChangeSnapshot | undefined>;
  readEffectivePracticesAtSnapshot(
    root: StorageRoot,
    expected: StoreSnapshotIdentity,
    ids: readonly string[],
  ): Promise<readonly EffectivePractice[]>;
  withSnapshotFence<T>(
    root: StorageRoot,
    expected: StoreSnapshotIdentity,
    publish: () => Promise<T>,
  ): Promise<T>;
}

export type { InstalledPackDetails } from "../model/pack-details";
export type { InstalledPackCatalogEntry, InstalledPackCatalogResult, InstalledPackPracticesResult };

function upgrade(
  root: StorageRoot,
  candidate: PackCandidate,
  diagnostics?: readonly ValidationIssue[],
  options?: UpgradeOptions,
): Promise<InstallResult>;
function upgrade(
  root: StorageRoot,
  candidate: PackCandidate,
  diagnostics: readonly ValidationIssue[] | undefined,
  options: HigherOnlyUpgradeOptions,
): Promise<InstallResult | UnchangedPackVersion>;
function upgrade(
  root: StorageRoot,
  candidate: PackCandidate,
  diagnostics?: readonly ValidationIssue[],
  options?: UpgradeOptions | HigherOnlyUpgradeOptions,
): Promise<InstallResult | UnchangedPackVersion> {
  return installOrUpgrade(root.rootPath, candidate, "upgrade", diagnostics, options);
}

/** Create the LocalStore facade backed by single-master SQLite WAL persistence. */
export function createLocalStore(): LocalStore {
  return {
    getEffectivePractice(root, practiceId) {
      return getEffectivePractice(root.rootPath, practiceId);
    },
    getEffectivePracticeWithPackRoots(root, practiceId) {
      return getEffectivePracticeWithPackRoots(root.rootPath, practiceId);
    },
    open(root) {
      return openLocalStore(root.rootPath);
    },
    readInstalledPackCatalog(root) {
      return readInstalledPackCatalog(root.rootPath);
    },
    readInstalledPackDetails(root) {
      return readInstalledPackDetails(root.rootPath);
    },
    readInstalledPackPractices(root, packName) {
      return readInstalledPackPractices(root.rootPath, packName);
    },
    readInstalledPackVersions(root) {
      return readInstalledPackVersions(root.rootPath);
    },
    install(root, candidate, diagnostics, installOptions) {
      return installOrUpgrade(root.rootPath, candidate, "install", diagnostics, installOptions);
    },
    upgrade,
    uninstall(root, packName) {
      return uninstallPack(root.rootPath, packName);
    },
    reindex(root) {
      return reindexStore(root.rootPath);
    },
    readEffectivePractices(root) {
      return readEffectivePracticesFromStore(root.rootPath);
    },
    readTriggeredPractices(root) {
      return readTriggeredPracticesFromStore(root.rootPath);
    },
    readTriggeredPracticesSnapshot(root) {
      return readTriggeredPracticesSnapshotFromStore(root.rootPath);
    },
    readSnapshotIdentity(root) {
      return readSnapshotIdentity(root.rootPath);
    },
    readEffectivePracticeSnapshot(root) {
      return readEffectivePracticeSnapshot(root.rootPath);
    },
    readEffectivePracticeChanges(root, afterEffectiveRevision) {
      return readEffectivePracticeChanges(root.rootPath, afterEffectiveRevision);
    },
    readEffectivePracticesAtSnapshot(root, expected, ids) {
      return readEffectivePracticesAtSnapshot(root.rootPath, expected, ids);
    },
    withSnapshotFence(root, expected, publish) {
      return withSnapshotFence(root.rootPath, expected, publish);
    },
  };
}

export type {
  EffectivePractice,
  EffectivePracticeChangeSnapshot,
  EffectivePracticeSnapshot,
  EffectivePracticeSourceLocator,
  EffectivePracticeWithPackRoots,
  PackCandidate,
  RevisionDelta,
  StoreSnapshotIdentity,
  StoredTriggeredPractice,
  StoredTriggeredPracticesSnapshot,
};
