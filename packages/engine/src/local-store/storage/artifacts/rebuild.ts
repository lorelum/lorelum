import {
  buildEffectivePractices,
  type EffectivePractice,
  type PackSnapshot,
  type PracticeSource,
} from "../../model";
import { ManifestError } from "../errors";
import type {
  InstalledPackManifestEntry,
  InstalledPacksManifest,
} from "../manifest/manifest-store";

import { artifactPath, calculateArtifactDigest } from "./artifact-store";
import { decodeSnapshot } from "./snapshot-codec";

export interface RebuiltPackCorpus {
  readonly packs: readonly InstalledPackManifestEntry[];
  readonly effectivePractices: readonly EffectivePractice[];
}

function enrichedEntry(
  entry: InstalledPackManifestEntry,
  pack: PackSnapshot,
): InstalledPackManifestEntry {
  return {
    ...entry,
    ...(pack.description === undefined ? {} : { description: pack.description }),
    ...(pack.applies_to === undefined ? {} : { appliesTo: pack.applies_to }),
  };
}

/** Reconstruct the effective corpus exclusively from digest-verified active Pack snapshots. */
export async function rebuildEffectivePracticesFromManifest(
  rootPath: string,
  manifest: InstalledPacksManifest,
): Promise<RebuiltPackCorpus> {
  const decodedEntries = await Promise.all(
    manifest.packs.map(async (entry) => {
      const artifactDir = artifactPath(rootPath, entry.storageKey, entry.artifactDigest);
      if ((await calculateArtifactDigest(artifactDir)) !== entry.artifactDigest) {
        throw new ManifestError(artifactDir, "artifact digest does not match the active manifest");
      }
      const decoded = await decodeSnapshot(artifactDir);
      if (
        decoded.candidate.pack.name !== entry.packName ||
        decoded.candidate.pack.version !== entry.packVersion
      ) {
        throw new ManifestError(artifactDir, "snapshot Pack identity differs from the manifest");
      }
      return {
        entry: enrichedEntry(entry, decoded.candidate.pack),
        sources: decoded.candidate.sources,
      };
    }),
  );
  const allSources: PracticeSource[] = [];
  const packs: InstalledPackManifestEntry[] = [];
  for (const item of decodedEntries) {
    packs.push(item.entry);
    allSources.push(...item.sources);
  }
  return {
    packs,
    effectivePractices: buildEffectivePractices(allSources),
  };
}
