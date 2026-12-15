import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";

import type { NormalizedPracticeTriggers, TriggerEvent } from "@lorelum/format";

import type { LocalStore, StorageRoot } from "../local-store";
import { resolveProjectContext } from "../project-context";
import { matchTriggerPathGlob, toRelativePosixPath } from "./glob";

export type TriggerPracticeOrigin = "store" | "project";

export interface TriggeredPracticeMatch {
  readonly practiceId: string;
  readonly contentDigest: string;
  readonly title: string;
  readonly appliesWhen: string;
  readonly severity: string;
  readonly triggers: NormalizedPracticeTriggers;
  readonly packName: string;
  readonly origin: TriggerPracticeOrigin;
  /** In-memory path-matching base directory; never serialized to external protocols. */
  readonly matchBasePath?: string;
  readonly matchedEvent?: TriggerEvent;
  readonly matchedPaths?: readonly string[];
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

interface CandidateRecord {
  readonly practiceId: string;
  readonly contentDigest: string;
  readonly title: string;
  readonly appliesWhen: string;
  readonly severity: string;
  readonly triggers: NormalizedPracticeTriggers;
  readonly packName: string;
  readonly origin: TriggerPracticeOrigin;
  readonly matchBasePath?: string;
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
async function canonicalTargetPath(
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

  const matchedEvent =
    hasEventFilter && candidate.triggers.events?.includes(event) === true ? event : undefined;

  let matchedPaths: string[] | undefined;
  if (
    hasPathFilter &&
    candidate.triggers.paths !== undefined &&
    candidate.triggers.paths.length > 0 &&
    candidate.matchBasePath !== undefined
  ) {
    const hits: string[] = [];
    for (const filePath of filePaths) {
      const relativePosix = toRelativePosixPath(candidate.matchBasePath, filePath);
      if (relativePosix === undefined) continue;
      if (candidate.triggers.paths.some((glob) => matchTriggerPathGlob(glob, relativePosix))) {
        hits.push(relativePosix);
      }
    }
    if (hits.length > 0) matchedPaths = hits;
  }

  if (matchedEvent === undefined && matchedPaths === undefined) {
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

/**
 * Offline, read-only deterministic trigger lookup combining LocalStore metadata
 * (`WHERE triggers_json IS NOT NULL`, never reading Store Practice bodies) and
 * active ProjectContext layers without starting the Backend.
 */
export async function queryDeterministicTriggers(
  options: QueryDeterministicTriggersOptions,
): Promise<readonly TriggeredPracticeMatch[]> {
  const resolvedWorkspace = await canonicalWorkspaceRoot(options.workspaceRoot);

  // Resolve project layers only (empty Store base) so Store Practice bodies are never materialized.
  const projectSnapshot =
    options.noProject === true
      ? undefined
      : await resolveProjectContext({
          store: {
            async readEffectivePracticeSnapshot() {
              return EMPTY_STORE_SNAPSHOT;
            },
          },
          storageRoot: options.storageRoot,
          ...(options.workspaceRoot === undefined ? {} : { startDirectory: options.workspaceRoot }),
          ...(options.projectRoot === undefined ? {} : { projectRoot: options.projectRoot }),
        });

  const relativeBase = resolvedWorkspace ?? projectSnapshot?.projectRootPath;
  const canonicalFilePaths =
    options.filePaths === undefined || options.filePaths.length === 0
      ? undefined
      : await Promise.all(
          options.filePaths.map((filePath) => canonicalTargetPath(filePath, relativeBase)),
        );

  const candidates: CandidateRecord[] = [];
  const activeProjectPracticeIds = new Set<string>();

  if (projectSnapshot !== undefined) {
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

    for (const effective of projectSnapshot.practices) {
      activeProjectPracticeIds.add(effective.practiceId);
      const triggers = effective.practice.triggers;
      if (triggers === undefined) continue;
      const active = activeProjectSources.get(effective.practiceId);
      const packName = active?.packName ?? effective.sources[0]?.packName ?? "";
      const matchBasePath =
        active?.layerDepth !== undefined
          ? (projectSnapshot.layerRootPaths?.[active.layerDepth] ?? projectSnapshot.projectRootPath)
          : projectSnapshot.projectRootPath;

      candidates.push({
        practiceId: effective.practiceId,
        contentDigest: effective.contentDigest,
        title: effective.practice.title,
        appliesWhen: effective.practice.applies_when,
        severity: effective.practice.severity ?? "warn",
        triggers,
        packName,
        origin: "project",
        matchBasePath,
      });
    }
  }

  const includeStore =
    projectSnapshot === undefined || projectSnapshot.effectiveConfig.base === "user";
  if (includeStore) {
    const stored = await options.store.readTriggeredPractices(options.storageRoot);
    const storeBase = resolvedWorkspace ?? projectSnapshot?.projectRootPath;
    for (const item of stored) {
      if (activeProjectPracticeIds.has(item.practiceId)) continue;
      const enabledPackName =
        projectSnapshot === undefined
          ? item.packNames[0]
          : item.packNames.find(
              (packName) => projectSnapshot.effectiveConfig.packs[packName]?.enabled !== false,
            );
      if (enabledPackName === undefined) continue;

      candidates.push({
        practiceId: item.practiceId,
        contentDigest: item.contentDigest,
        title: item.title,
        appliesWhen: item.appliesWhen,
        severity: item.severity,
        triggers: item.triggers,
        packName: enabledPackName,
        origin: "store",
        ...(storeBase === undefined ? {} : { matchBasePath: storeBase }),
      });
    }
  }

  candidates.sort((left, right) => compareCodeUnits(left.practiceId, right.practiceId));

  const matches: TriggeredPracticeMatch[] = [];
  for (const candidate of candidates) {
    const match = matchCandidate(candidate, options.event, canonicalFilePaths);
    if (match !== undefined) matches.push(match);
  }
  return matches;
}
