import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { isPortablePackName, SEMVER_REGEX } from "@lorelum/format/primitives";

import { ManifestError } from "../errors";

export const MANIFEST_FILE_NAME = "installed-packs.json";
export const MANIFEST_SCHEMA_VERSION = 2;

export interface InstalledPackManifestEntry {
  readonly packName: string;
  readonly packVersion: string;
  readonly artifactDigest: string;
  readonly storageKey: string;
  readonly installedAt: string;
  readonly description?: string;
  readonly appliesTo?: readonly string[];
  /** Opaque JSON preserved across commits; projected by source consumers. */
  readonly updateSource?: unknown;
}

export interface InstalledPacksManifest {
  readonly schemaVersion: 2;
  readonly generation: number;
  readonly effectiveRevision: number;
  readonly packs: readonly InstalledPackManifestEntry[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function manifestPath(rootPath: string): string {
  return join(rootPath, MANIFEST_FILE_NAME);
}

/** Validate the recovery backup manifest (v2 layout only). */
export function parseManifest(text: string, path: string): InstalledPacksManifest {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new ManifestError(path, "not valid JSON", error);
  }
  if (!isRecord(value) || value.schemaVersion !== MANIFEST_SCHEMA_VERSION) {
    throw new ManifestError(path, "has an unsupported layout version");
  }
  if (
    !isNonNegativeInteger(value.generation) ||
    !isNonNegativeInteger(value.effectiveRevision) ||
    !Array.isArray(value.packs)
  ) {
    throw new ManifestError(path, "has an unsupported shape");
  }
  const seenNames = new Set<string>();
  const packs: InstalledPackManifestEntry[] = [];
  for (const entry of value.packs) {
    if (
      !isRecord(entry) ||
      typeof entry.packName !== "string" ||
      !isPortablePackName(entry.packName) ||
      typeof entry.packVersion !== "string" ||
      !SEMVER_REGEX.test(entry.packVersion) ||
      typeof entry.artifactDigest !== "string" ||
      !/^[a-f0-9]{64}$/.test(entry.artifactDigest) ||
      typeof entry.storageKey !== "string" ||
      entry.storageKey !== entry.packName ||
      typeof entry.installedAt !== "string" ||
      Number.isNaN(Date.parse(entry.installedAt)) ||
      seenNames.has(entry.packName)
    ) {
      throw new ManifestError(path, "contains an invalid Pack entry");
    }
    seenNames.add(entry.packName);
    packs.push({
      packName: entry.packName,
      packVersion: entry.packVersion,
      artifactDigest: entry.artifactDigest,
      storageKey: entry.storageKey,
      installedAt: entry.installedAt,
      ...(typeof entry.description === "string" ? { description: entry.description } : {}),
      ...(Array.isArray(entry.appliesTo) && entry.appliesTo.every((x) => typeof x === "string")
        ? { appliesTo: entry.appliesTo }
        : {}),
      ...(entry.updateSource === undefined ? {} : { updateSource: entry.updateSource }),
    });
  }
  packs.sort((l, r) => (l.packName < r.packName ? -1 : l.packName > r.packName ? 1 : 0));
  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    generation: value.generation,
    effectiveRevision: value.effectiveRevision,
    packs,
  };
}

export function createEmptyManifest(): InstalledPacksManifest {
  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    generation: 0,
    effectiveRevision: 0,
    packs: [],
  };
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

export async function tryReadManifest(
  rootPath: string,
): Promise<InstalledPacksManifest | undefined> {
  const path = manifestPath(rootPath);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return undefined;
    throw new ManifestError(path, "cannot be read", error);
  }
  return parseManifest(text, path);
}

/** Atomically write the backup recovery manifest mirror. */
export async function writeManifest(
  rootPath: string,
  manifest: InstalledPacksManifest,
): Promise<void> {
  const path = manifestPath(rootPath);
  const temporaryPath = `${path}.tmp-${crypto.randomUUID()}`;
  const serialized = serializeManifest(manifest);
  await mkdir(dirname(path), { recursive: true });
  try {
    await writeFile(temporaryPath, serialized, "utf8");
    await rename(temporaryPath, path);
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined);
    throw new ManifestError(path, "cannot be published atomically", error);
  }
}
