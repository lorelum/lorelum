import { createHash } from "node:crypto";
import { lstat, readdir, realpath } from "node:fs/promises";
import { dirname, join, parse } from "node:path";

import {
  loadProjectConfig,
  resolveProjectPaths,
  type ProjectConfig,
  type ProjectPackConfig,
} from "@lorelum/config";

import type { EffectivePractice } from "../local-store";
import { indexCorpusDigest } from "../query/artifacts/cache";
import { loadProjectPack, ProjectPackLoadError } from "./load-pack";
import {
  InvalidProjectRootError,
  type ContextSourceStatus,
  type EffectiveProjectConfig,
  type ProjectContextSnapshot,
  type ProjectContextWarning,
  type ResolveProjectContextOptions,
} from "./types";

interface Layer {
  readonly path: string;
  readonly depth: number;
  readonly config: ProjectConfig;
  readonly configInvalid: boolean;
}

interface Candidate {
  readonly effectivePractice: EffectivePractice;
  readonly source: EffectivePractice["sources"][number];
  readonly scope: "project" | "store";
  readonly packName: string;
  readonly layerDepth: number;
  readonly priority: number;
  readonly sourceKey: string;
}

function hash(parts: readonly string[]): string {
  const hasher = createHash("sha256");
  for (const part of parts) {
    hasher.update(part, "utf8");
    hasher.update("\0", "utf8");
  }
  return hasher.digest("hex");
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function mergeConfig(
  current: EffectiveProjectConfig,
  layer: ProjectConfig,
): EffectiveProjectConfig {
  const packs: Record<string, { readonly enabled: boolean; readonly priority: number }> = {
    ...current.packs,
  };
  for (const [name, raw] of Object.entries(layer.packs ?? {})) {
    const previous = packs[name] ?? { enabled: true, priority: 0 };
    packs[name] = {
      enabled: raw.enabled ?? previous.enabled,
      priority: raw.priority ?? previous.priority,
    };
  }
  const warnBroadTriggerPaths =
    layer.validate?.warnBroadTriggerPaths ?? current.validate?.warnBroadTriggerPaths;
  return {
    base: layer.base ?? current.base,
    packs,
    ...(warnBroadTriggerPaths === undefined ? {} : { validate: { warnBroadTriggerPaths } }),
  };
}

async function resolvedDirectory(path: string): Promise<string | undefined> {
  const resolved = await realpath(path).catch(() => undefined);
  if (resolved === undefined) return undefined;
  const info = await lstat(resolved).catch(() => undefined);
  return info?.isDirectory() ? resolved : undefined;
}

/**
 * Walk ancestors from an already-resolved directory upward, using a single `lstat`
 * per level and calling `realpath` only when `.lorelum` actually exists.
 */
async function discoverLayerPaths(
  resolvedStart: string,
  storeRootIdentity: string | undefined,
): Promise<readonly string[]> {
  const paths: string[] = [];
  for (let current = resolvedStart; ; current = dirname(current)) {
    const markerPath = resolveProjectPaths(current).lorelumDirectory;
    if (storeRootIdentity !== undefined && markerPath === storeRootIdentity) {
      break;
    }
    // eslint-disable-next-line no-await-in-loop -- ancestor traversal stops at the Store boundary.
    const marker = await lstat(markerPath).catch(() => undefined);
    if (marker !== undefined) {
      if (storeRootIdentity !== undefined) {
        // eslint-disable-next-line no-await-in-loop -- check symlinked Store boundary only when present
        const resolvedMarker = await realpath(markerPath).catch(() => undefined);
        if (resolvedMarker === storeRootIdentity) break;
      }
      if (marker.isDirectory() && !marker.isSymbolicLink()) {
        paths.push(current);
      }
    }
    if (current === parse(current).root) break;
  }
  paths.reverse();
  return paths;
}

async function explicitLayerPath(
  projectRoot: string,
  storeRootIdentity: string | undefined,
): Promise<string> {
  const path = await resolvedDirectory(projectRoot);
  if (path === undefined) throw new InvalidProjectRootError();
  const markerPath = resolveProjectPaths(path).lorelumDirectory;
  const marker = await lstat(markerPath).catch(() => undefined);
  if (
    marker === undefined ||
    !marker.isDirectory() ||
    marker.isSymbolicLink() ||
    (storeRootIdentity !== undefined && markerPath === storeRootIdentity)
  ) {
    throw new InvalidProjectRootError();
  }
  return path;
}

async function loadLayers(paths: readonly string[]): Promise<{
  readonly layers: readonly Layer[];
  readonly warnings: readonly ProjectContextWarning[];
}> {
  const layers: Layer[] = [];
  const warnings: ProjectContextWarning[] = [];
  for (const [depth, path] of paths.entries()) {
    // eslint-disable-next-line no-await-in-loop -- layer fold is ordered by parent-to-child precedence.
    const loaded = await loadProjectConfig(path);
    const layer: Layer = {
      path,
      depth,
      config: loaded.config,
      configInvalid: loaded.state === "invalid",
    };
    if (layer.config.inherit === false) {
      layers.length = 0;
      warnings.length = 0;
    }
    layers.push(layer);
    if (layer.configInvalid) warnings.push({ code: "config.invalid", layerDepth: depth });
  }
  return { layers, warnings };
}

async function listPackDirectories(layer: Layer): Promise<{
  readonly directories: readonly string[];
  readonly unsafeEntryFound: boolean;
}> {
  const directory = resolveProjectPaths(layer.path).packsDirectory;
  const info = await lstat(directory).catch(() => undefined);
  if (info === undefined) return { directories: [], unsafeEntryFound: false };
  if (info.isSymbolicLink() || !info.isDirectory()) throw new ProjectPackLoadError();
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => undefined);
  if (entries === undefined) throw new ProjectPackLoadError();
  return {
    directories: entries
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
      .map((entry) => join(directory, entry.name))
      .sort(compareCodeUnits),
    unsafeEntryFound: entries.some((entry) => entry.isSymbolicLink()),
  };
}

function candidateOrder(left: Candidate, right: Candidate): number {
  if (left.scope !== right.scope) return left.scope === "project" ? -1 : 1;
  return (
    right.priority - left.priority ||
    right.layerDepth - left.layerDepth ||
    compareCodeUnits(left.sourceKey, right.sourceKey)
  );
}

function sourceStatus(candidate: Candidate, status: "active" | "shadowed"): ContextSourceStatus {
  return {
    scope: candidate.scope,
    status,
    packName: candidate.packName,
    practiceId: candidate.effectivePractice.practiceId,
    sourcePath: candidate.source.sourcePath,
    ...(candidate.scope === "project" ? { layerDepth: candidate.layerDepth } : {}),
  };
}

function effectiveSettings(config: EffectiveProjectConfig, packName: string): ProjectPackConfig {
  return config.packs[packName] ?? {};
}

export async function resolveProjectContext(
  options: ResolveProjectContextOptions,
): Promise<ProjectContextSnapshot | undefined> {
  if (options.noProject === true) return undefined;
  const storeRootIdentity = await resolvedDirectory(options.storageRoot.rootPath);
  const start =
    options.projectRoot === undefined
      ? await resolvedDirectory(options.startDirectory ?? process.cwd())
      : await explicitLayerPath(options.projectRoot, storeRootIdentity);
  if (start === undefined) return undefined;
  const discovered = await discoverLayerPaths(start, storeRootIdentity);
  if (discovered.length === 0) return undefined;
  let eligiblePaths = discovered;
  if (options.layerFilter !== undefined) {
    const allowed: string[] = [];
    const excluded: string[] = [];
    for (const layerPath of discovered) {
      // eslint-disable-next-line no-await-in-loop -- bounded small ancestor chain
      if (await options.layerFilter(layerPath)) {
        allowed.push(layerPath);
      } else {
        excluded.push(layerPath);
      }
    }
    if (excluded.length > 0) options.onExcludedLayers?.(excluded);
    if (allowed.length === 0) return undefined;
    eligiblePaths = allowed;
  }
  const leafPath = eligiblePaths.at(-1)!;
  const loaded = await loadLayers(eligiblePaths);
  if (loaded.layers.length === 0) return undefined;

  let config: EffectiveProjectConfig = { base: "user", packs: {} };
  for (const layer of loaded.layers) config = mergeConfig(config, layer.config);

  const warnings = [...loaded.warnings];
  const candidates: Candidate[] = [];
  const statuses: ContextSourceStatus[] = [];
  const isEnabled = (packName: string): boolean =>
    effectiveSettings(config, packName).enabled !== false;

  for (const layer of loaded.layers) {
    let directories: readonly string[];
    try {
      // eslint-disable-next-line no-await-in-loop -- preserve a bounded layer traversal.
      const discoveredPacks = await listPackDirectories(layer);
      directories = discoveredPacks.directories;
      if (discoveredPacks.unsafeEntryFound) {
        warnings.push({ code: "source.unsafe", layerDepth: layer.depth });
      }
    } catch {
      warnings.push({ code: "source.unsafe", layerDepth: layer.depth });
      continue;
    }
    for (const directory of directories) {
      try {
        // eslint-disable-next-line no-await-in-loop -- each Pack has an independent bounded decode budget.
        const loadedPack = await loadProjectPack(directory, { isEnabled });
        const settings = effectiveSettings(config, loadedPack.pack.name);
        if (settings.enabled === false) continue;
        for (const ignored of loadedPack.ignoredPracticeIds) {
          warnings.push({
            code: "practice.invalid",
            layerDepth: layer.depth,
            packName: loadedPack.pack.name,
            practiceId: ignored,
          });
          statuses.push({
            scope: "project",
            status: "ignored",
            layerDepth: layer.depth,
            packName: loadedPack.pack.name,
            practiceId: ignored,
          });
        }
        for (const effectivePractice of loadedPack.practices) {
          const source = effectivePractice.sources[0];
          if (source === undefined) continue;
          candidates.push({
            effectivePractice,
            source,
            scope: "project",
            packName: loadedPack.pack.name,
            layerDepth: layer.depth,
            priority: settings.priority ?? 0,
            sourceKey: `${loadedPack.pack.name}/${directory}/${source.sourcePath}`,
          });
        }
      } catch {
        warnings.push({ code: "pack.invalid", layerDepth: layer.depth });
      }
    }
  }

  if (config.base === "user") {
    const storeSnapshot = await options.store.readEffectivePracticeSnapshot(options.storageRoot);
    for (const effectivePractice of storeSnapshot.practices) {
      const source = effectivePractice.sources[0];
      if (source === undefined) continue;
      candidates.push({
        effectivePractice,
        source,
        scope: "store",
        packName: source.packName,
        layerDepth: -1,
        priority: Number.NEGATIVE_INFINITY,
        sourceKey: `${source.packName}/${source.sourcePath}`,
      });
    }
  }

  const byPractice = new Map<string, Candidate[]>();
  for (const candidate of candidates) {
    const existing = byPractice.get(candidate.effectivePractice.practiceId);
    if (existing === undefined) byPractice.set(candidate.effectivePractice.practiceId, [candidate]);
    else existing.push(candidate);
  }
  const practices: EffectivePractice[] = [];
  for (const group of byPractice.values()) {
    group.sort(candidateOrder);
    const winner = group[0]!;
    practices.push(winner.effectivePractice);
    statuses.push(sourceStatus(winner, "active"));
    for (let i = 1; i < group.length; i++) statuses.push(sourceStatus(group[i]!, "shadowed"));
  }
  practices.sort((left, right) => compareCodeUnits(left.practiceId, right.practiceId));
  statuses.sort(
    (left, right) =>
      compareCodeUnits(left.practiceId ?? "", right.practiceId ?? "") ||
      compareCodeUnits(left.packName, right.packName) ||
      compareCodeUnits(left.sourcePath ?? "", right.sourcePath ?? ""),
  );

  // `leafPath` is already canonical from `resolvedDirectory`.
  const projectRootId = hash(["project-context-root/v1", leafPath]);
  const corpusDigest = indexCorpusDigest(practices);
  const contextDigest = hash([
    "project-context-snapshot/v1",
    projectRootId,
    JSON.stringify(config),
    corpusDigest,
  ]);
  const layerRootPaths: Record<number, string> = {};
  for (const layer of loaded.layers) {
    layerRootPaths[layer.depth] = layer.path;
  }
  return {
    kind: "project",
    projectRootId,
    projectRootPath: leafPath,
    layerRootPaths: Object.freeze(layerRootPaths),
    layers: loaded.layers.map((layer) => ({ depth: layer.depth })),
    effectiveConfig: config,
    practices,
    sources: statuses,
    contextDigest,
    indexCorpusDigest: corpusDigest,
    state: warnings.length === 0 ? "ready" : "degraded",
    warnings,
  };
}
