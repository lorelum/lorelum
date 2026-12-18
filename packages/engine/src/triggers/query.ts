import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

import type { NormalizedPracticeTriggers, TriggerEvent } from "@lorelum/format";

import type {
  LocalStore,
  StorageRoot,
  StoreSnapshotIdentity,
  StoredTriggeredPractice,
} from "../local-store";
import { resolveProjectContext, type ProjectContextSnapshot } from "../project-context";
import { matchTriggerPathGlob, toRelativePosixPath } from "./glob";
import type { ProjectTrustResolver } from "./trust";

export type TriggerPracticeOrigin = "store" | "project";

export interface TriggeredPracticeMatch {
  readonly practiceId: string;
  readonly contentDigest: string;
  readonly title: string;
  readonly appliesWhen: string;
  readonly severity: string;
  readonly triggers: NormalizedPracticeTriggers;
  /** Primary display Pack name (first enabled Pack for multi-source Store Practices). */
  readonly packName: string;
  /** All enabled Pack names supplying this canonical Practice in the active context. */
  readonly packNames: readonly string[];
  readonly origin: TriggerPracticeOrigin;
  /** Safe project layer depth when `origin === "project"`; undefined for Store entries. */
  readonly layerDepth?: number;
  /** In-memory path-matching base directory; never serialized to external protocols. */
  readonly matchBasePath?: string;
  readonly matchedEvent?: TriggerEvent;
  readonly matchedPaths?: readonly string[];
  /** True when an untrusted project layer shadows this Store Practice ID locally. */
  readonly storeReadRequiresNoProject?: boolean;
}

export interface QueryDeterministicTriggersOptions {
  readonly store: Pick<LocalStore, "readTriggeredPractices">;
  readonly storageRoot: StorageRoot;
  readonly workspaceRoot?: string;
  readonly projectRoot?: string;
  readonly noProject?: boolean;
  readonly event?: TriggerEvent;
  readonly filePaths?: readonly string[];
}

export interface QueryTriggersForEvaluationOptions {
  readonly store: Pick<LocalStore, "readTriggeredPracticesSnapshot">;
  readonly storageRoot: StorageRoot;
  readonly workspaceRoot?: string;
  readonly projectRoot?: string;
  readonly noProject?: boolean;
  readonly event?: TriggerEvent;
  readonly filePaths?: readonly string[];
  readonly trustResolver: ProjectTrustResolver;
  readonly includeUntrustedDiagnostics?: boolean;
}

export interface QueryTriggersForEvaluationResult {
  readonly matches: readonly TriggeredPracticeMatch[];
  readonly untrustedMatches: readonly TriggeredPracticeMatch[];
  readonly storeSnapshot?: StoreSnapshotIdentity;
  /** In-memory canonical bodies for matched project Practices (avoids re-scanning disk). */
  readonly projectBodiesById: ReadonlyMap<string, string>;
  /** Normalized workspace root used for relative signal path reporting. */
  readonly resolvedWorkspaceRoot?: string;
}

interface CandidateRecord {
  readonly practiceId: string;
  readonly contentDigest: string;
  readonly title: string;
  readonly appliesWhen: string;
  readonly severity: string;
  readonly triggers: NormalizedPracticeTriggers;
  readonly packName: string;
  readonly packNames: readonly string[];
  readonly origin: TriggerPracticeOrigin;
  readonly layerDepth?: number;
  readonly matchBasePath?: string;
  readonly storeReadRequiresNoProject?: boolean;
}

const EMPTY_STORE_SNAPSHOT = Object.freeze({ practices: Object.freeze([]) });

async function canonicalWorkspaceRoot(
  workspaceRoot: string | undefined,
): Promise<string | undefined> {
  if (workspaceRoot === undefined) return undefined;
  return realpath(workspaceRoot).catch(() => resolve(workspaceRoot));
}

/**
 * Resolve `filePath` through the nearest existing ancestor's `realpath` so symlinked
 * directories cannot bypass containment even when nested child directories do not exist yet.
 */
export async function canonicalTargetPath(
  filePath: string,
  baseRoot: string | undefined,
): Promise<string> {
  const normalized = filePath.includes("\\") ? filePath.replaceAll("\\", sep) : filePath;
  const absolute = isAbsolute(normalized)
    ? resolve(normalized)
    : baseRoot !== undefined
      ? resolve(baseRoot, normalized)
      : normalized;
  if (!isAbsolute(absolute)) return absolute;

  const missingTail: string[] = [];
  let cursor = absolute;
  while (true) {
    // eslint-disable-next-line no-await-in-loop -- bounded upward walk to nearest existing ancestor
    const resolved = await realpath(cursor).catch(() => undefined);
    if (resolved !== undefined) {
      return missingTail.length === 0 ? resolved : join(resolved, ...missingTail.reverse());
    }
    const parent = dirname(cursor);
    if (parent === cursor) return absolute;
    missingTail.push(basename(cursor));
    cursor = parent;
  }
}

/**
 * Match one candidate against `(event, filePaths)`:
 * - No filters at all: unfiltered enumeration (returns candidate as-is).
 * - `events` only: requires matching `event`.
 * - `paths` only: requires at least one matching path (works for both file-edit and commit/delivery file lists).
 * - `events` + `paths` both declared: AND semantics — BOTH `event` AND at least one path must match.
 */
function matchCandidate(
  candidate: CandidateRecord,
  event: TriggerEvent | undefined,
  filePaths: readonly string[] | undefined,
): TriggeredPracticeMatch | undefined {
  const hasEventFilter = event !== undefined;
  const hasPathFilter = filePaths !== undefined && filePaths.length > 0;

  if (!hasEventFilter && !hasPathFilter) {
    return candidate;
  }

  const declaredEvents = candidate.triggers.events;
  const declaredPaths = candidate.triggers.paths;
  const hasDeclaredEvents = declaredEvents !== undefined && declaredEvents.length > 0;
  const hasDeclaredPaths = declaredPaths !== undefined && declaredPaths.length > 0;

  const matchedEvent =
    hasEventFilter && hasDeclaredEvents && declaredEvents.includes(event) ? event : undefined;

  let matchedPaths: string[] | undefined;
  if (hasPathFilter && hasDeclaredPaths && candidate.matchBasePath !== undefined) {
    const hits: string[] = [];
    for (const filePath of filePaths) {
      const relativePosix = toRelativePosixPath(candidate.matchBasePath, filePath);
      if (relativePosix === undefined) continue;
      if (declaredPaths.some((glob) => matchTriggerPathGlob(glob, relativePosix))) {
        hits.push(relativePosix);
      }
    }
    if (hits.length > 0) matchedPaths = hits;
  }

  if (hasDeclaredEvents && hasDeclaredPaths) {
    if (matchedEvent === undefined || matchedPaths === undefined) return undefined;
  } else if (hasDeclaredEvents) {
    if (matchedEvent === undefined) return undefined;
  } else if (hasDeclaredPaths) {
    if (matchedPaths === undefined) return undefined;
  } else {
    return undefined;
  }

  return {
    ...candidate,
    ...(matchedEvent === undefined ? {} : { matchedEvent }),
    ...(matchedPaths === undefined ? {} : { matchedPaths }),
  };
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function extractProjectCandidates(projectSnapshot: ProjectContextSnapshot): {
  readonly candidates: readonly CandidateRecord[];
  readonly activeIds: ReadonlySet<string>;
  readonly bodiesById: ReadonlyMap<string, string>;
} {
  const activeProjectSources = new Map<
    string,
    { readonly packName: string; readonly layerDepth?: number }
  >();
  for (const source of projectSnapshot.sources) {
    if (
      source.status === "active" &&
      source.scope === "project" &&
      source.practiceId !== undefined
    ) {
      activeProjectSources.set(source.practiceId, {
        packName: source.packName,
        ...(source.layerDepth === undefined ? {} : { layerDepth: source.layerDepth }),
      });
    }
  }

  const candidates: CandidateRecord[] = [];
  const activeIds = new Set<string>();
  const bodiesById = new Map<string, string>();

  for (const effective of projectSnapshot.practices) {
    activeIds.add(effective.practiceId);
    const triggers = effective.practice.triggers;
    if (triggers === undefined) continue;
    const active = activeProjectSources.get(effective.practiceId);
    const packName = active?.packName ?? effective.sources[0]?.packName ?? "";
    const layerDepth = active?.layerDepth;
    const matchBasePath =
      layerDepth !== undefined
        ? (projectSnapshot.layerRootPaths?.[layerDepth] ?? projectSnapshot.projectRootPath)
        : projectSnapshot.projectRootPath;

    bodiesById.set(effective.practiceId, effective.practice.body ?? "");
    candidates.push({
      practiceId: effective.practiceId,
      contentDigest: effective.contentDigest,
      title: effective.practice.title,
      appliesWhen: effective.practice.applies_when,
      severity: effective.practice.severity ?? "warn",
      triggers,
      packName,
      packNames: [packName],
      origin: "project",
      ...(layerDepth === undefined ? {} : { layerDepth }),
      matchBasePath,
    });
  }

  return { candidates, activeIds, bodiesById };
}

function appendStoreCandidates(
  target: CandidateRecord[],
  stored: readonly StoredTriggeredPractice[],
  activeProjectIds: ReadonlySet<string>,
  projectSnapshot: ProjectContextSnapshot | undefined,
  storeBase: string | undefined,
  untrustedShadowedIds?: ReadonlySet<string>,
): void {
  for (const item of stored) {
    if (activeProjectIds.has(item.practiceId)) continue;
    const enabledPacks =
      projectSnapshot === undefined
        ? item.packNames
        : item.packNames.filter(
            (packName) => projectSnapshot.effectiveConfig.packs[packName]?.enabled !== false,
          );
    if (enabledPacks.length === 0) continue;

    target.push({
      practiceId: item.practiceId,
      contentDigest: item.contentDigest,
      title: item.title,
      appliesWhen: item.appliesWhen,
      severity: item.severity,
      triggers: item.triggers,
      packName: enabledPacks[0]!,
      packNames: enabledPacks,
      origin: "store",
      ...(storeBase === undefined ? {} : { matchBasePath: storeBase }),
      ...(untrustedShadowedIds?.has(item.practiceId) ? { storeReadRequiresNoProject: true } : {}),
    });
  }
}

function sortAndFilterMatches(
  candidates: CandidateRecord[],
  event: TriggerEvent | undefined,
  canonicalFilePaths: readonly string[] | undefined,
): readonly TriggeredPracticeMatch[] {
  candidates.sort((left, right) => compareCodeUnits(left.practiceId, right.practiceId));
  const matches: TriggeredPracticeMatch[] = [];
  for (const candidate of candidates) {
    const match = matchCandidate(candidate, event, canonicalFilePaths);
    if (match !== undefined) matches.push(match);
  }
  return matches;
}

function resolveProjectLayersOnly(options: {
  readonly storageRoot: StorageRoot;
  readonly workspaceRoot?: string;
  readonly projectRoot?: string;
  readonly noProject?: boolean;
  readonly layerFilter?: (layerRootPath: string) => Promise<boolean> | boolean;
  readonly onExcludedLayers?: (excludedLayerPaths: readonly string[]) => void;
}): Promise<ProjectContextSnapshot | undefined> {
  if (options.noProject === true) return Promise.resolve(undefined);
  return resolveProjectContext({
    store: {
      async readEffectivePracticeSnapshot() {
        return EMPTY_STORE_SNAPSHOT;
      },
    },
    storageRoot: options.storageRoot,
    ...(options.workspaceRoot === undefined ? {} : { startDirectory: options.workspaceRoot }),
    ...(options.projectRoot === undefined ? {} : { projectRoot: options.projectRoot }),
    ...(options.layerFilter === undefined ? {} : { layerFilter: options.layerFilter }),
    ...(options.onExcludedLayers === undefined
      ? {}
      : { onExcludedLayers: options.onExcludedLayers }),
  });
}

/**
 * Offline, read-only deterministic trigger lookup combining LocalStore metadata
 * (`WHERE triggers_json IS NOT NULL`, never reading Store Practice bodies) and
 * active ProjectContext layers without starting the Backend.
 */
export async function queryDeterministicTriggers(
  options: QueryDeterministicTriggersOptions,
): Promise<readonly TriggeredPracticeMatch[]> {
  const resolvedWorkspace = await canonicalWorkspaceRoot(options.workspaceRoot);
  const projectSnapshot = await resolveProjectLayersOnly(options);

  const relativeBase = resolvedWorkspace ?? projectSnapshot?.projectRootPath;
  const canonicalFilePaths =
    options.filePaths === undefined || options.filePaths.length === 0
      ? undefined
      : await Promise.all(
          options.filePaths.map((filePath) => canonicalTargetPath(filePath, relativeBase)),
        );

  const candidates: CandidateRecord[] = [];
  const activeProjectIds = new Set<string>();
  if (projectSnapshot !== undefined) {
    const extracted = extractProjectCandidates(projectSnapshot);
    for (const id of extracted.activeIds) activeProjectIds.add(id);
    candidates.push(...extracted.candidates);
  }

  if (projectSnapshot === undefined || projectSnapshot.effectiveConfig.base === "user") {
    const stored = await options.store.readTriggeredPractices(options.storageRoot);
    appendStoreCandidates(
      candidates,
      stored,
      activeProjectIds,
      projectSnapshot,
      resolvedWorkspace ?? projectSnapshot?.projectRootPath,
    );
  }

  return sortAndFilterMatches(candidates, options.event, canonicalFilePaths);
}

/**
 * Trust-aware trigger query used by Stage 2 policy evaluation:
 * Filters untrusted `.lorelum/` layers BEFORE ProjectContext merges `base`/`packs`/shadowing,
 * returns a single-transaction StoreSnapshotIdentity for snapshot-consistent body reads,
 * and separately collects untrusted diagnostics for `lore trigger explain` reusing the layer partition.
 */
export async function queryDeterministicTriggersForEvaluation(
  options: QueryTriggersForEvaluationOptions,
): Promise<QueryTriggersForEvaluationResult> {
  const resolvedWorkspace = await canonicalWorkspaceRoot(options.workspaceRoot);
  const excludedLayerPaths: string[] = [];

  const trustedProjectSnapshot = await resolveProjectLayersOnly({
    ...options,
    layerFilter: (layerRootPath) => options.trustResolver.isTrusted(layerRootPath),
    onExcludedLayers: (paths) => excludedLayerPaths.push(...paths),
  });

  // Reuse the already-partitioned excludedLayerPaths without re-running trust checks.
  const untrustedCandidates: CandidateRecord[] = [];
  const untrustedShadowedIds = new Set<string>();
  let firstUntrustedRoot: string | undefined;

  if (excludedLayerPaths.length > 0 && options.noProject !== true) {
    firstUntrustedRoot = excludedLayerPaths.at(-1);
    const excludedSet = new Set(excludedLayerPaths);
    const untrustedSnapshot = await resolveProjectLayersOnly({
      ...options,
      layerFilter: (layerRootPath) => excludedSet.has(layerRootPath),
    });
    if (untrustedSnapshot !== undefined) {
      const extracted = extractProjectCandidates(untrustedSnapshot);
      for (const id of extracted.activeIds) untrustedShadowedIds.add(id);
      if (options.includeUntrustedDiagnostics === true) {
        untrustedCandidates.push(...extracted.candidates);
      }
    }
  }

  const relativeBase =
    resolvedWorkspace ?? trustedProjectSnapshot?.projectRootPath ?? firstUntrustedRoot;
  const canonicalFilePaths =
    options.filePaths === undefined || options.filePaths.length === 0
      ? undefined
      : await Promise.all(
          options.filePaths.map((filePath) => canonicalTargetPath(filePath, relativeBase)),
        );

  const candidates: CandidateRecord[] = [];
  const activeProjectIds = new Set<string>();
  const projectBodiesById = new Map<string, string>();

  if (trustedProjectSnapshot !== undefined) {
    const extracted = extractProjectCandidates(trustedProjectSnapshot);
    for (const id of extracted.activeIds) activeProjectIds.add(id);
    for (const [id, body] of extracted.bodiesById) projectBodiesById.set(id, body);
    candidates.push(...extracted.candidates);
  }

  let storeSnapshot: StoreSnapshotIdentity | undefined;
  if (
    trustedProjectSnapshot === undefined ||
    trustedProjectSnapshot.effectiveConfig.base === "user"
  ) {
    const storeResult = await options.store.readTriggeredPracticesSnapshot(options.storageRoot);
    storeSnapshot = storeResult.identity;
    appendStoreCandidates(
      candidates,
      storeResult.practices,
      activeProjectIds,
      trustedProjectSnapshot,
      resolvedWorkspace ?? trustedProjectSnapshot?.projectRootPath,
      untrustedShadowedIds,
    );
  }

  return {
    matches: sortAndFilterMatches(candidates, options.event, canonicalFilePaths),
    untrustedMatches: sortAndFilterMatches(untrustedCandidates, options.event, canonicalFilePaths),
    ...(storeSnapshot === undefined ? {} : { storeSnapshot }),
    projectBodiesById,
    ...(resolvedWorkspace === undefined ? {} : { resolvedWorkspaceRoot: resolvedWorkspace }),
  };
}
