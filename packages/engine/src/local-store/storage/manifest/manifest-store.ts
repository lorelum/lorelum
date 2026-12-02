import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { isPortablePackName, PACK_NAME_REGEX, SEMVER_REGEX } from "@lorelum/format";

import { ManifestError } from "../errors";
import { parsePackUpdateSource, type PackUpdateSource } from "./update-source";

export const MANIFEST_FILE_NAME = "installed-packs.json";
export const MANIFEST_SCHEMA_VERSION = 2;
export type StoreLayoutVersion = 1 | 2;

/** Derive the key from a known identity, never the identity from a directory name. */
export function storageKeyFor(layout: StoreLayoutVersion, packName: string): string {
  return layout === 1 ? "p-" + packName : packName;
}

export interface InstalledPackManifestEntry {
  packName: string;
  packVersion: string;
  artifactDigest: string;
  storageKey: string;
  installedAt: string;
  updateSource?: PackUpdateSource;
}

export interface InstalledPacksManifest {
  schemaVersion: StoreLayoutVersion;
  generation: number;
  effectiveRevision: number;
  packs: readonly InstalledPackManifestEntry[];
}

/** Compare the ordered Active Pack projection with the authoritative manifest. */
export function installedPackEntriesEqual(
  left: readonly InstalledPackManifestEntry[],
  right: readonly InstalledPackManifestEntry[],
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (entry, index) =>
        entry.packName === right[index]?.packName &&
        entry.packVersion === right[index]?.packVersion &&
        entry.artifactDigest === right[index]?.artifactDigest &&
        entry.storageKey === right[index]?.storageKey &&
        entry.installedAt === right[index]?.installedAt,
    )
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function manifestPath(rootPath: string): string {
  return join(rootPath, MANIFEST_FILE_NAME);
}

/** Validate and freeze the recovery-source manifest before any caller uses it. */
export function parseManifest(text: string, path: string): InstalledPacksManifest {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new ManifestError(path, "not valid JSON", error);
  }
  if (
    !isRecord(value) ||
    (value.schemaVersion !== 1 && value.schemaVersion !== MANIFEST_SCHEMA_VERSION)
  ) {
    throw new ManifestError(path, "has an unsupported layout version");
  }
  if (
    !isNonNegativeInteger(value.generation) ||
    !isNonNegativeInteger(value.effectiveRevision) ||
    !Array.isArray(value.packs)
  ) {
    throw new ManifestError(path, "has an unsupported shape");
  }
  const layout = value.schemaVersion;
  const seenNames = new Set<string>();
  const packs = value.packs.map((entry) => {
    if (
      !isRecord(entry) ||
      typeof entry.packName !== "string" ||
      !(layout === 1 ? PACK_NAME_REGEX.test(entry.packName) : isPortablePackName(entry.packName)) ||
      typeof entry.packVersion !== "string" ||
      !SEMVER_REGEX.test(entry.packVersion) ||
      typeof entry.artifactDigest !== "string" ||
      !/^[a-f0-9]{64}$/.test(entry.artifactDigest) ||
      typeof entry.storageKey !== "string" ||
      entry.storageKey !== storageKeyFor(layout, entry.packName) ||
      typeof entry.installedAt !== "string" ||
      Number.isNaN(Date.parse(entry.installedAt)) ||
      new Date(entry.installedAt).toISOString() !== entry.installedAt ||
      seenNames.has(entry.packName)
    ) {
      throw new ManifestError(path, "contains an invalid Pack entry");
    }
    seenNames.add(entry.packName);
    return Object.freeze({
      packName: entry.packName,
      packVersion: entry.packVersion,
      artifactDigest: entry.artifactDigest,
      storageKey: entry.storageKey,
      installedAt: entry.installedAt,
      ...(entry.updateSource === undefined
        ? {}
        : { updateSource: parsePackUpdateSource(entry.updateSource, path) }),
    });
  });
  if (
    packs.some(
      (entry, index) =>
        index > 0 && compareCodeUnits(packs[index - 1]?.packName ?? "", entry.packName) >= 0,
    )
  ) {
    throw new ManifestError(path, "Pack entries must be ordered by packName");
  }
  return Object.freeze({
    schemaVersion: layout,
    generation: value.generation,
    effectiveRevision: value.effectiveRevision,
    packs: Object.freeze(packs),
  });
}

export function createEmptyManifest(): InstalledPacksManifest {
  return Object.freeze({
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    generation: 0,
    effectiveRevision: 0,
    packs: Object.freeze([]),
  });
}

export function serializeManifest(manifest: InstalledPacksManifest): string {
  return JSON.stringify(manifest) + "\n";
}

export async function readManifest(rootPath: string): Promise<InstalledPacksManifest> {
  const path = manifestPath(rootPath);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw new ManifestError(path, "cannot be read", error);
  }
  return parseManifest(text, path);
}

/** Read the manifest, or `undefined` when it has never been published (fresh store). */
export async function tryReadManifest(
  rootPath: string,
): Promise<InstalledPacksManifest | undefined> {
  const path = manifestPath(rootPath);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw new ManifestError(path, "cannot be read", error);
  }
  return parseManifest(text, path);
}

/** Atomically publish the sole recovery-source manifest. */
export async function writeManifest(
  rootPath: string,
  manifest: InstalledPacksManifest,
): Promise<void> {
  const path = manifestPath(rootPath);
  const temporaryPath = path + ".tmp-" + crypto.randomUUID();
  const serialized = serializeManifest(manifest);
  parseManifest(serialized, path);
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(temporaryPath, serialized, "utf8");
    await rename(temporaryPath, path);
  } catch (error) {
    throw new ManifestError(path, "cannot be published atomically", error);
  }
}
