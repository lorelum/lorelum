/* eslint-disable no-await-in-loop -- Prune inspects and removes each artifact directory sequentially. */
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";

import { acquireMutationLock } from "../../local-store/storage/mutation-lock";
import { contentArtifactCachePaths } from "./cache";
import {
  contentArtifactCacheCatalogStatus,
  removeContentArtifactCacheArtifactRecords,
} from "./cache-catalog";
import { pruneSharedVectorCache, sharedVectorCacheStatus } from "./vector-cache";

const ARTIFACT_ID = /^[a-f0-9]{64}$/;

type ArtifactKind = "keyword" | "semantic";

interface ArtifactDirectory {
  readonly artifactId: string;
  readonly kind: ArtifactKind;
  readonly directory: string;
  readonly byteSize: number;
  readonly hasReady: boolean;
  readonly hasProgress: boolean;
}

export interface ContentArtifactCacheStatus {
  readonly artifactCount: number;
  readonly keywordArtifactCount: number;
  readonly semanticArtifactCount: number;
  readonly progressArtifactCount: number;
  readonly artifactByteSize: number;
  readonly vectorCount: number;
  readonly vectorByteSize: number;
  readonly catalogArtifactCount: number;
}

export interface ContentArtifactCachePruneResult {
  readonly removedArtifactCount: number;
  readonly skippedArtifactCount: number;
  readonly removedArtifactByteSize: number;
  readonly removedVectorByteSize: number;
}

async function artifactDirectories(cacheRoot: string): Promise<readonly ArtifactDirectory[]> {
  const artifacts = contentArtifactCachePaths(cacheRoot).artifacts;
  const values: ArtifactDirectory[] = [];
  for (const kind of ["keyword", "semantic"] as const) {
    const directory = join(artifacts, kind);
    let entries: readonly string[];
    try {
      entries = await readdir(directory);
    } catch {
      continue;
    }
    for (const artifactId of entries) {
      if (!ARTIFACT_ID.test(artifactId)) continue;
      const artifactDirectory = join(directory, artifactId);
      const [readyStat, progressStat] = await Promise.all([
        stat(join(artifactDirectory, "active.sqlite")).catch(() => undefined),
        stat(join(artifactDirectory, "progress.sqlite")).catch(() => undefined),
      ]);
      if (readyStat === undefined && progressStat === undefined) continue;
      values.push({
        artifactId,
        kind,
        directory: artifactDirectory,
        byteSize: (readyStat?.size ?? 0) + (progressStat?.size ?? 0),
        hasReady: readyStat !== undefined,
        hasProgress: progressStat !== undefined,
      });
    }
  }
  return values;
}

/** Read cache state without creating a cache database or contacting a Backend. */
export async function contentArtifactCacheStatus(
  cacheRoot: string,
): Promise<ContentArtifactCacheStatus> {
  const [artifacts, vectors, catalog] = await Promise.all([
    artifactDirectories(cacheRoot),
    sharedVectorCacheStatus(cacheRoot),
    contentArtifactCacheCatalogStatus(cacheRoot),
  ]);
  let keywordArtifactCount = 0;
  let semanticArtifactCount = 0;
  let progressArtifactCount = 0;
  let artifactByteSize = 0;
  for (const artifact of artifacts) {
    if (artifact.kind === "keyword") keywordArtifactCount += 1;
    else semanticArtifactCount += 1;
    if (artifact.hasProgress) progressArtifactCount += 1;
    artifactByteSize += artifact.byteSize;
  }
  return {
    artifactCount: artifacts.length,
    keywordArtifactCount,
    semanticArtifactCount,
    progressArtifactCount,
    artifactByteSize,
    vectorCount: vectors.vectorCount,
    vectorByteSize: vectors.byteSize,
    catalogArtifactCount: catalog.artifactCount,
  };
}

/**
 * Discard unused derived cache artifacts without touching canonical sources or LocalStore.
 * Skips any artifact currently held by an active writer lock or open OS file handle.
 */
export async function pruneContentArtifactCache(
  cacheRoot: string,
): Promise<ContentArtifactCachePruneResult> {
  const artifacts = await artifactDirectories(cacheRoot);
  const removed: string[] = [];
  let removedArtifactByteSize = 0;
  let skippedArtifactCount = 0;
  for (const artifact of artifacts) {
    const writerDir = join(artifact.directory, "writer");
    let lock: Awaited<ReturnType<typeof acquireMutationLock>>;
    try {
      await mkdir(writerDir, { recursive: true });
      lock = await acquireMutationLock(writerDir, { waitMs: 0 });
    } catch {
      skippedArtifactCount += 1;
      continue;
    }
    let deleted = false;
    try {
      const entries = await readdir(artifact.directory);
      for (const name of entries) {
        if (name === "writer") continue;
        await rm(join(artifact.directory, name), { recursive: true, force: true });
      }
      deleted = true;
    } catch {
      skippedArtifactCount += 1;
    } finally {
      await lock.release();
    }
    if (deleted) {
      // Only remove the outer directory if no builder immediately recreated files inside it.
      await rm(writerDir, { recursive: true, force: true }).catch(() => undefined);
      await rm(artifact.directory, { recursive: false, force: false }).catch(() => undefined);
      removed.push(artifact.artifactId);
      removedArtifactByteSize += artifact.byteSize;
    }
  }
  await removeContentArtifactCacheArtifactRecords(cacheRoot, removed);
  const removedVectorByteSize =
    skippedArtifactCount === 0 ? await pruneSharedVectorCache(cacheRoot) : 0;
  return {
    removedArtifactCount: removed.length,
    skippedArtifactCount,
    removedArtifactByteSize,
    removedVectorByteSize,
  };
}
