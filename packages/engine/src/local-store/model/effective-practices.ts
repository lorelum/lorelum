import { InvalidPracticeSourceError, PracticeConflictError } from "./errors";
import { isPracticeSourcePath } from "./candidate";
import type {
  EffectivePractice,
  PackCandidate,
  PracticeSource,
  ReconciledPractices,
  RevisionDelta,
} from "./types";

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareSources(left: PracticeSource, right: PracticeSource): number {
  return (
    compareCodeUnits(left.packName, right.packName) ||
    compareCodeUnits(left.sourcePath, right.sourcePath)
  );
}

function assertValidSource(source: PracticeSource, expectedPackName?: string): void {
  if (expectedPackName !== undefined && source.packName !== expectedPackName) {
    throw new InvalidPracticeSourceError(source.practiceId, "pack name differs from its candidate");
  }
  if (source.practiceId !== source.canonicalPractice.practice.id) {
    throw new InvalidPracticeSourceError(
      source.practiceId,
      "practice id differs from canonical snapshot",
    );
  }
  if (!isPracticeSourcePath(source.sourcePath)) {
    throw new InvalidPracticeSourceError(
      source.practiceId,
      "source path is not a normalized Practice path",
    );
  }
  if (source.contentDigest !== source.canonicalPractice.contentDigest) {
    throw new InvalidPracticeSourceError(source.practiceId, "canonical content or digest mismatch");
  }
}

export function buildEffectivePractices(
  sources: readonly PracticeSource[],
): readonly EffectivePractice[] {
  const byPracticeId = new Map<string, PracticeSource[]>();
  for (const source of sources) {
    const group = byPracticeId.get(source.practiceId);
    if (group === undefined) byPracticeId.set(source.practiceId, [source]);
    else group.push(source);
  }

  const effectivePractices: EffectivePractice[] = [];
  for (const [practiceId, group] of byPracticeId) {
    group.sort(compareSources);
    const primary = group[0]!;
    for (let i = 1; i < group.length; i++) {
      const source = group[i]!;
      if (source.contentDigest !== primary.contentDigest) {
        throw new PracticeConflictError(practiceId, source.packName, primary.packName);
      }
    }
    effectivePractices.push({
      practiceId,
      contentDigest: primary.contentDigest,
      canonicalContent: primary.canonicalPractice.canonicalContent,
      practice: primary.canonicalPractice.practice,
      sources: group,
    });
  }
  effectivePractices.sort((left, right) => compareCodeUnits(left.practiceId, right.practiceId));
  return effectivePractices;
}

export function diffEffectivePractices(
  previous: readonly EffectivePractice[],
  next: readonly EffectivePractice[],
): RevisionDelta {
  const previousDigests = new Map(previous.map((p) => [p.practiceId, p.contentDigest]));
  const nextDigests = new Map(next.map((p) => [p.practiceId, p.contentDigest]));
  const added: string[] = [];
  const changed: string[] = [];
  const invalidated: string[] = [];

  for (const [practiceId, digest] of nextDigests) {
    const prev = previousDigests.get(practiceId);
    if (prev === undefined) added.push(practiceId);
    else if (prev !== digest) changed.push(practiceId);
  }
  for (const practiceId of previousDigests.keys()) {
    if (!nextDigests.has(practiceId)) invalidated.push(practiceId);
  }
  added.sort(compareCodeUnits);
  changed.sort(compareCodeUnits);
  invalidated.sort(compareCodeUnits);
  return { added, changed, invalidated };
}

/** Deduplicate Practice IDs touched by a sequence of Effective Practice revisions. */
export function revisionDeltaPracticeIds(
  deltas: readonly RevisionDelta[],
  includeInvalidated = false,
): readonly string[] {
  const ids = new Set<string>();
  for (const delta of deltas) {
    for (const practiceId of delta.added) ids.add(practiceId);
    for (const practiceId of delta.changed) ids.add(practiceId);
    if (includeInvalidated) {
      for (const practiceId of delta.invalidated) ids.add(practiceId);
    }
  }
  return [...ids];
}

/**
 * Reconcile one candidate into the active source set in O(N).
 * Set `replacePackName` for upgrades so that Pack's old sources are dropped before conflict checks.
 */
export function reconcileEffectivePractices(
  existingSources: readonly PracticeSource[],
  candidate: PackCandidate,
  replacePackName?: string,
): ReconciledPractices {
  if (replacePackName !== undefined && replacePackName !== candidate.pack.name) {
    throw new InvalidPracticeSourceError(
      candidate.pack.name,
      "replacement pack name differs from candidate pack name",
    );
  }
  for (const source of candidate.sources) assertValidSource(source, candidate.pack.name);
  for (const source of existingSources) assertValidSource(source);

  const previous = buildEffectivePractices(existingSources);
  const retainedSources = existingSources.filter((source) => source.packName !== replacePackName);
  const retainedById = new Map<string, PracticeSource>();
  for (const retained of retainedSources) {
    if (!retainedById.has(retained.practiceId)) retainedById.set(retained.practiceId, retained);
  }
  for (const source of candidate.sources) {
    const retained = retainedById.get(source.practiceId);
    if (retained !== undefined && retained.contentDigest !== source.contentDigest) {
      throw new PracticeConflictError(source.practiceId, candidate.pack.name, retained.packName);
    }
  }

  const sources = [...retainedSources, ...candidate.sources].sort(compareSources);
  const effectivePractices = buildEffectivePractices(sources);
  const delta = diffEffectivePractices(previous, effectivePractices);
  return {
    sources,
    effectivePractices,
    delta,
    advancesEffectiveRevision:
      delta.added.length > 0 || delta.changed.length > 0 || delta.invalidated.length > 0,
  };
}

/** Rebuild the Effective Practice view after removing all sources of one Pack. */
export function removePackSources(
  existingSources: readonly PracticeSource[],
  packName: string,
): ReconciledPractices {
  for (const source of existingSources) assertValidSource(source);
  const previous = buildEffectivePractices(existingSources);
  const sources = existingSources
    .filter((source) => source.packName !== packName)
    .sort(compareSources);
  const effectivePractices = buildEffectivePractices(sources);
  const delta = diffEffectivePractices(previous, effectivePractices);
  return {
    sources,
    effectivePractices,
    delta,
    advancesEffectiveRevision:
      delta.added.length > 0 || delta.changed.length > 0 || delta.invalidated.length > 0,
  };
}
