import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { ManifestError } from "../errors";
import {
  parseManifest,
  serializeManifest,
  type InstalledPacksManifest,
} from "../manifest/manifest-store";

export const OPERATIONS_DIRECTORY_NAME = "operations";

export type OperationType = "install" | "upgrade" | "uninstall" | "reindex" | "migrate-layout";

/**
 * One manifest-mutating operation's recovery record (ADR 0007 §8). The two
 * manifests are complete, schema-validated payloads (serialized), never
 * deltas — rollback never reconstructs a Pack list from tuple values.
 */
export interface OperationJournalRecord {
  operationId: string;
  operationType: OperationType;
  oldGeneration: number;
  targetGeneration: number;
  oldEffectiveRevision: number;
  targetEffectiveRevision: number;
  oldManifest: string;
  targetManifest: string;
  createdAt: string;
}

export function operationsDirectory(rootPath: string): string {
  return join(rootPath, OPERATIONS_DIRECTORY_NAME);
}

export function operationJournalPath(rootPath: string, operationId: string): string {
  return join(operationsDirectory(rootPath), operationId + ".json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

const OPERATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const OPERATION_TYPES: readonly OperationType[] = [
  "install",
  "upgrade",
  "uninstall",
  "reindex",
  "migrate-layout",
];

/** Validate and freeze a journal record read from disk before anyone trusts it. */
export function parseOperationJournalRecord(text: string, path: string): OperationJournalRecord {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ManifestError(path, "journal record is not valid JSON");
  }
  if (
    !isRecord(value) ||
    typeof value.operationId !== "string" ||
    !OPERATION_ID_PATTERN.test(value.operationId) ||
    typeof value.operationType !== "string" ||
    !OPERATION_TYPES.includes(value.operationType as OperationType) ||
    !isNonNegativeInteger(value.oldGeneration) ||
    !isNonNegativeInteger(value.targetGeneration) ||
    !isNonNegativeInteger(value.oldEffectiveRevision) ||
    !isNonNegativeInteger(value.targetEffectiveRevision) ||
    typeof value.oldManifest !== "string" ||
    typeof value.targetManifest !== "string" ||
    typeof value.createdAt !== "string" ||
    Number.isNaN(Date.parse(value.createdAt))
  ) {
    throw new ManifestError(path, "journal record has an unsupported shape");
  }
  // The recovery payloads must be valid manifests; a corrupt preimage or
  // target image is an unrecoverable journal, not a recoverable one.
  const before = parseManifest(value.oldManifest, path);
  const after = parseManifest(value.targetManifest, path);
  if (
    before.generation !== value.oldGeneration ||
    before.effectiveRevision !== value.oldEffectiveRevision ||
    after.generation !== value.targetGeneration ||
    after.effectiveRevision !== value.targetEffectiveRevision
  ) {
    throw new ManifestError(path, "journal tuples differ from their manifests");
  }
  if (value.operationType === "migrate-layout") {
    // Both images have already proved their version-specific name/key mapping.
    // Nothing besides layout, keys, and generation may change in this operation.
    if (
      before.schemaVersion !== 1 ||
      after.schemaVersion !== 2 ||
      after.generation !== before.generation + 1 ||
      before.effectiveRevision !== after.effectiveRevision ||
      before.packs.length !== after.packs.length ||
      !before.packs.every((entry, i) => {
        const target = after.packs[i]!;
        return isDeepStrictEqual({ ...entry, storageKey: target.storageKey }, target);
      })
    ) {
      throw new ManifestError(path, "invalid layout migration images");
    }
  } else if (before.schemaVersion !== after.schemaVersion) {
    throw new ManifestError(path, "ordinary journal cannot change Store layout");
  }
  return Object.freeze({
    operationId: value.operationId,
    operationType: value.operationType as OperationType,
    oldGeneration: value.oldGeneration,
    targetGeneration: value.targetGeneration,
    oldEffectiveRevision: value.oldEffectiveRevision,
    targetEffectiveRevision: value.targetEffectiveRevision,
    oldManifest: value.oldManifest,
    targetManifest: value.targetManifest,
    createdAt: value.createdAt,
  });
}

/** Build a journal record for an operation that will publish `targetManifest`. */
export function createOperationJournalRecord(
  operationType: OperationType,
  oldManifest: InstalledPacksManifest,
  targetManifest: InstalledPacksManifest,
): OperationJournalRecord {
  return Object.freeze({
    operationId: crypto.randomUUID(),
    operationType,
    oldGeneration: oldManifest.generation,
    targetGeneration: targetManifest.generation,
    oldEffectiveRevision: oldManifest.effectiveRevision,
    targetEffectiveRevision: targetManifest.effectiveRevision,
    oldManifest: serializeManifest(oldManifest),
    targetManifest: serializeManifest(targetManifest),
    createdAt: new Date().toISOString(),
  });
}

/** Atomically persist a journal record before the target manifest is published. */
export async function writeOperationJournal(
  rootPath: string,
  record: OperationJournalRecord,
): Promise<void> {
  const path = operationJournalPath(rootPath, record.operationId);
  const temporaryPath = path + ".tmp-" + crypto.randomUUID();
  await mkdir(operationsDirectory(rootPath), { recursive: true });
  try {
    await writeFile(temporaryPath, JSON.stringify(record), "utf8");
    await rename(temporaryPath, path);
  } catch (error) {
    await unlink(temporaryPath).catch(() => undefined);
    throw new ManifestError(path, "cannot persist operation journal", error);
  }
}

/** Read a single journal record; throws ManifestError when absent or invalid. */
export async function readOperationJournal(
  rootPath: string,
  operationId: string,
): Promise<OperationJournalRecord> {
  const path = operationJournalPath(rootPath, operationId);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw new ManifestError(path, "journal record cannot be read", error);
  }
  const record = parseOperationJournalRecord(text, path);
  if (record.operationId !== operationId) {
    throw new ManifestError(path, "journal identity differs from its filename");
  }
  return record;
}

/** List persisted journal operation ids, oldest first. */
export async function listOperationJournals(rootPath: string): Promise<readonly string[]> {
  let entries;
  try {
    entries = await readdir(operationsDirectory(rootPath));
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return [];
    }
    throw new ManifestError(operationsDirectory(rootPath), "cannot list operation journals", error);
  }
  const operationIds = entries
    .filter((entry) => entry.endsWith(".json"))
    .map((entry) => entry.slice(0, -".json".length))
    .filter((operationId) => OPERATION_ID_PATTERN.test(operationId))
    .sort();
  return operationIds;
}

/**
 * The manual SQLite baseline predates the current journal protocol and its
 * reset historically discards uninterpretable legacy records. A recognizable
 * layout/future operation, however, may own the only copy of a Pack in a slot.
 */
export async function assertLegacyJournalsReplaceable(rootPath: string): Promise<void> {
  for (const id of await listOperationJournals(rootPath)) {
    const path = operationJournalPath(rootPath, id);
    // eslint-disable-next-line no-await-in-loop -- check each record before destructive reset
    const text = await readFile(path, "utf8");
    let header: unknown;
    try {
      header = JSON.parse(text);
    } catch {
      continue;
    }
    if (!isRecord(header) || !("operationType" in header)) continue;
    const record = parseOperationJournalRecord(text, path);
    if (record.operationType === "migrate-layout") {
      throw new ManifestError(
        path,
        `cannot reset ${rootPath}: pending Pack layout migration ${id}`,
      );
    }
  }
}

/** Remove a journal record once the operation has converged (or rolled back). */
export async function clearOperationJournal(rootPath: string, operationId: string): Promise<void> {
  try {
    await unlink(operationJournalPath(rootPath, operationId));
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
      return; // already cleared; idempotent
    }
    throw new ManifestError(
      operationJournalPath(rootPath, operationId),
      "cannot clear journal",
      error,
    );
  }
}
