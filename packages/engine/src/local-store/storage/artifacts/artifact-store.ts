import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import { join, relative, sep } from "node:path";

import { isPortablePackName } from "@lorelum/format/primitives";

import { ArtifactIntegrityError } from "../errors";

function posixRelative(rootPath: string, path: string): string {
  return relative(rootPath, path).split(sep).join("/");
}

async function collectFiles(
  rootPath: string,
  directory: string,
  out: { readonly path: string; readonly rel: string }[],
): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      throw new ArtifactIntegrityError(path, "symbolic links are not allowed in a snapshot");
    }
    if (entry.isDirectory()) {
      // eslint-disable-next-line no-await-in-loop -- bounded recursive walk
      await collectFiles(rootPath, path, out);
    } else if (entry.isFile()) {
      out.push({ path, rel: posixRelative(rootPath, path) });
    }
  }
}

const NUL = Buffer.from([0]);
const LF = Buffer.from([10]);

/** Hash every regular snapshot file using path-NUL-content-LF encoding. */
export async function calculateArtifactDigest(snapshotPath: string): Promise<string> {
  const files: { readonly path: string; readonly rel: string }[] = [];
  await collectFiles(snapshotPath, snapshotPath, files);
  files.sort((l, r) => (l.rel < r.rel ? -1 : l.rel > r.rel ? 1 : 0));
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(file.rel, "utf8");
    hash.update(NUL);
    // eslint-disable-next-line no-await-in-loop -- deterministic hash order
    hash.update(await readFile(file.path));
    hash.update(LF);
  }
  return hash.digest("hex");
}

export interface SealedSnapshot {
  readonly snapshotPath: string;
  readonly artifactDigest: string;
}

/** Seal a staged snapshot by computing its content digest. */
export async function sealSnapshot(snapshotPath: string): Promise<SealedSnapshot> {
  const artifactDigest = await calculateArtifactDigest(snapshotPath);
  return { snapshotPath, artifactDigest };
}

export function artifactPath(rootPath: string, storageKey: string, artifactDigest: string): string {
  if (!isPortablePackName(storageKey) || !/^[a-f0-9]{64}$/.test(artifactDigest)) {
    throw new ArtifactIntegrityError(rootPath, "storage key or artifact digest is unsafe");
  }
  return join(rootPath, "packs", storageKey, artifactDigest);
}

export interface ArtifactReference {
  readonly storageKey: string;
  readonly artifactDigest: string;
}

export interface PromoteArtifactOptions {
  readonly replaceCorruptTarget?: {
    readonly activeReferences: readonly ArtifactReference[];
  };
}

export interface PromoteArtifactResult {
  readonly targetPath: string;
  readonly stagedSnapshotConsumed: boolean;
}

/**
 * Promote a sealed staging snapshot into its content-addressed Pack directory.
 * Reuses an already-valid existing target; replaces an unreferenced corrupt target if authorized.
 */
export async function promoteArtifact(
  rootPath: string,
  storageKey: string,
  sealedSnapshot: SealedSnapshot,
  options: PromoteArtifactOptions = {},
): Promise<PromoteArtifactResult> {
  const { snapshotPath: stagedSnapshotPath, artifactDigest } = sealedSnapshot;
  const target = artifactPath(rootPath, storageKey, artifactDigest);
  try {
    const existing = await lstat(target);
    if (existing.isSymbolicLink()) {
      throw new ArtifactIntegrityError(target, "target must not be a symbolic link");
    }
    if (!existing.isDirectory()) {
      throw new ArtifactIntegrityError(target, "target is not a directory");
    }
    let existingDigest: string | undefined;
    try {
      existingDigest = await calculateArtifactDigest(target);
    } catch {
      // Malformed target is replaceable when unreferenced.
    }
    if (existingDigest === artifactDigest) {
      return { targetPath: target, stagedSnapshotConsumed: false };
    }
    const authorization = options.replaceCorruptTarget;
    if (authorization === undefined) {
      throw new ArtifactIntegrityError(target, "existing artifact digest differs");
    }
    if (
      authorization.activeReferences.some(
        (ref) => ref.storageKey === storageKey && ref.artifactDigest === artifactDigest,
      )
    ) {
      throw new ArtifactIntegrityError(
        target,
        "cannot replace an artifact referenced by an active Pack",
      );
    }

    const quarantine = `${target}.corrupt-${crypto.randomUUID()}`;
    await rename(target, quarantine);
    try {
      await rename(stagedSnapshotPath, target);
    } catch (error) {
      await rename(quarantine, target).catch(() => undefined);
      throw error;
    }
    await rm(quarantine, { recursive: true, force: true }).catch(() => undefined);
    return { targetPath: target, stagedSnapshotConsumed: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
      if (error instanceof ArtifactIntegrityError) throw error;
      throw new ArtifactIntegrityError(target, "cannot inspect promotion target", error);
    }
  }
  await mkdir(join(rootPath, "packs", storageKey), { recursive: true });
  await rename(stagedSnapshotPath, target);
  return { targetPath: target, stagedSnapshotConsumed: true };
}
