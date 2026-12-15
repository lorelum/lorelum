import { asc, countDistinct, eq, inArray, isNotNull } from "drizzle-orm";
import {
  PracticeTriggersSchema,
  normalizePracticeTriggers,
  type NormalizedPracticeTriggers,
} from "@lorelum/format";

import type { EffectivePractice } from "../../model";
import {
  activePacks,
  effectivePractices,
  localStoreMetadata,
  practiceSources,
} from "../../../persistence/schemas/local-store";
import type { LocalStoreDatabase } from "../../../persistence/schemas/database-types";
import { materializePracticeRows } from "./row-materializer";

import { SqliteStateError } from "../errors";
import type { InstalledPackManifestEntry } from "../manifest/manifest-store";

import { LOCAL_STORE_SCHEMA_VERSION } from "./migrations";

export interface StoreMetadataSnapshot {
  readonly schemaVersion: number;
  readonly generation: number;
  readonly effectiveRevision: number;
}

export interface EffectivePracticeSnapshot {
  readonly metadata: StoreMetadataSnapshot;
  readonly effectivePractices: readonly EffectivePractice[];
}

export interface LocalStoreSnapshot extends EffectivePracticeSnapshot {
  readonly activePacks: readonly InstalledPackManifestEntry[];
}

export interface PackPracticeRow {
  readonly practiceId: string;
  readonly title: string;
  readonly appliesWhen: string;
}

export interface StoredTriggeredPractice {
  readonly practiceId: string;
  readonly contentDigest: string;
  readonly title: string;
  readonly appliesWhen: string;
  readonly severity: string;
  readonly triggers: NormalizedPracticeTriggers;
  readonly packNames: readonly string[];
}

function parseOptionalJson<T>(raw: string | null): T | undefined {
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

export function readStoreMetadata(database: LocalStoreDatabase): StoreMetadataSnapshot | undefined {
  try {
    const row = database
      .select({
        schemaVersion: localStoreMetadata.schemaVersion,
        generation: localStoreMetadata.installedPacksGeneration,
        effectiveRevision: localStoreMetadata.effectiveRevision,
      })
      .from(localStoreMetadata)
      .where(eq(localStoreMetadata.singleton, 1))
      .get();
    if (row === undefined) return undefined;
    if (row.schemaVersion !== LOCAL_STORE_SCHEMA_VERSION) {
      throw new SqliteStateError("LocalStore metadata row is missing or malformed");
    }
    return {
      schemaVersion: row.schemaVersion,
      generation: row.generation,
      effectiveRevision: row.effectiveRevision,
    };
  } catch (error) {
    if (error instanceof SqliteStateError) throw error;
    throw new SqliteStateError("cannot read LocalStore metadata", error);
  }
}

const PRACTICE_COLUMNS = {
  practice_id: effectivePractices.practiceId,
  content_digest: effectivePractices.contentDigest,
  canonical_content: effectivePractices.canonicalContent,
  title: effectivePractices.title,
  stage: effectivePractices.stage,
  tech_stack_json: effectivePractices.techStackJson,
  applies_when: effectivePractices.appliesWhen,
  severity: effectivePractices.severity,
  effective_revision: effectivePractices.effectiveRevision,
  pack_name: practiceSources.packName,
  source_path: practiceSources.sourcePath,
  source_digest: practiceSources.contentDigest,
} as const;

export function materializeEffectivePractices(
  database: LocalStoreDatabase,
  metadata: StoreMetadataSnapshot,
): readonly EffectivePractice[] {
  const rows = database
    .select(PRACTICE_COLUMNS)
    .from(effectivePractices)
    .leftJoin(practiceSources, eq(practiceSources.practiceId, effectivePractices.practiceId))
    .orderBy(
      asc(effectivePractices.practiceId),
      asc(practiceSources.packName),
      asc(practiceSources.sourcePath),
    )
    .all();

  return materializePracticeRows(rows, metadata);
}

export function materializeEffectivePracticesByIds(
  database: LocalStoreDatabase,
  metadata: StoreMetadataSnapshot,
  ids: readonly string[],
): readonly EffectivePractice[] {
  if (ids.length === 0) return [];
  const uniqueIds = [...new Set(ids)];
  try {
    const rows = database
      .select(PRACTICE_COLUMNS)
      .from(effectivePractices)
      .leftJoin(practiceSources, eq(practiceSources.practiceId, effectivePractices.practiceId))
      .where(inArray(effectivePractices.practiceId, uniqueIds))
      .orderBy(
        asc(effectivePractices.practiceId),
        asc(practiceSources.packName),
        asc(practiceSources.sourcePath),
      )
      .all();
    return materializePracticeRows(rows, metadata);
  } catch (error) {
    if (error instanceof SqliteStateError) throw error;
    throw new SqliteStateError("cannot materialize selected Effective Practices", error);
  }
}

export function readEffectivePracticeSnapshot(
  database: LocalStoreDatabase,
): EffectivePracticeSnapshot {
  try {
    return database.transaction(() => {
      const metadata = readStoreMetadata(database);
      if (metadata === undefined) {
        throw new SqliteStateError("LocalStore metadata row is missing");
      }
      return {
        metadata,
        effectivePractices: materializeEffectivePractices(database, metadata),
      };
    });
  } catch (error) {
    if (error instanceof SqliteStateError) throw error;
    throw new SqliteStateError("cannot materialize Effective Practices", error);
  }
}

/** Read Active Pack rows ordered by packName, including persisted metadata. */
export function readActivePackEntries(
  database: LocalStoreDatabase,
): readonly InstalledPackManifestEntry[] {
  try {
    const rows = database
      .select({
        packName: activePacks.packName,
        packVersion: activePacks.packVersion,
        artifactDigest: activePacks.artifactDigest,
        storageKey: activePacks.storageKey,
        installedAt: activePacks.installedAt,
        description: activePacks.description,
        appliesToJson: activePacks.appliesToJson,
        updateSourceJson: activePacks.updateSourceJson,
      })
      .from(activePacks)
      .orderBy(asc(activePacks.packName))
      .all();
    return rows.map((row) => {
      const appliesTo = parseOptionalJson<readonly string[]>(row.appliesToJson);
      const updateSource = parseOptionalJson<unknown>(row.updateSourceJson);
      return {
        packName: row.packName,
        packVersion: row.packVersion,
        artifactDigest: row.artifactDigest,
        storageKey: row.storageKey,
        installedAt: row.installedAt,
        ...(row.description === null ? {} : { description: row.description }),
        ...(appliesTo === undefined ? {} : { appliesTo }),
        ...(updateSource === undefined ? {} : { updateSource }),
      };
    });
  } catch (error) {
    if (error instanceof SqliteStateError) throw error;
    throw new SqliteStateError("cannot materialize Active Pack rows", error);
  }
}

/** Fast practice count per installed Pack via GROUP BY (zero body materialization). */
export function readPackPracticeCounts(database: LocalStoreDatabase): ReadonlyMap<string, number> {
  try {
    const rows = database
      .select({
        packName: practiceSources.packName,
        practiceCount: countDistinct(practiceSources.practiceId),
      })
      .from(practiceSources)
      .groupBy(practiceSources.packName)
      .all();
    return new Map(rows.map((row) => [row.packName, row.practiceCount]));
  } catch (error) {
    throw new SqliteStateError("cannot count Pack Practices", error);
  }
}

/** Fast Practice summary rows for one installed Pack (zero canonical_content JSON parse). */
export function readPackPracticeSummaries(
  database: LocalStoreDatabase,
  packName: string,
): readonly PackPracticeRow[] {
  try {
    return database
      .select({
        practiceId: effectivePractices.practiceId,
        title: effectivePractices.title,
        appliesWhen: effectivePractices.appliesWhen,
      })
      .from(practiceSources)
      .innerJoin(effectivePractices, eq(effectivePractices.practiceId, practiceSources.practiceId))
      .where(eq(practiceSources.packName, packName))
      .orderBy(asc(effectivePractices.practiceId))
      .all();
  } catch (error) {
    throw new SqliteStateError("cannot read Pack Practice summaries", error);
  }
}

export function readPracticeIdsForPack(
  database: LocalStoreDatabase,
  packName: string,
): readonly string[] {
  try {
    return database
      .select({ practiceId: practiceSources.practiceId })
      .from(practiceSources)
      .where(eq(practiceSources.packName, packName))
      .orderBy(asc(practiceSources.practiceId))
      .all()
      .map((row) => row.practiceId);
  } catch (error) {
    throw new SqliteStateError("cannot read Pack Practice IDs", error);
  }
}

/**
 * Fast metadata-only read of Practices declaring deterministic triggers
 * (`WHERE triggers_json IS NOT NULL`, skipping `canonical_content` bodies).
 */
export function readTriggeredPractices(
  database: LocalStoreDatabase,
): readonly StoredTriggeredPractice[] {
  try {
    const rows = database
      .select({
        practiceId: effectivePractices.practiceId,
        contentDigest: effectivePractices.contentDigest,
        title: effectivePractices.title,
        appliesWhen: effectivePractices.appliesWhen,
        severity: effectivePractices.severity,
        triggersJson: effectivePractices.triggersJson,
        packName: practiceSources.packName,
      })
      .from(effectivePractices)
      .innerJoin(practiceSources, eq(practiceSources.practiceId, effectivePractices.practiceId))
      .where(isNotNull(effectivePractices.triggersJson))
      .orderBy(asc(effectivePractices.practiceId), asc(practiceSources.packName))
      .all();

    const results: StoredTriggeredPractice[] = [];
    let currentId: string | undefined;
    let currentPackNames: string[] = [];
    let currentMeta: Omit<StoredTriggeredPractice, "packNames"> | undefined;

    const flush = (): void => {
      if (currentMeta !== undefined) {
        results.push({ ...currentMeta, packNames: currentPackNames });
      }
    };

    for (const row of rows) {
      if (row.triggersJson === null) continue;
      if (currentId !== row.practiceId) {
        flush();
        const parsedRaw: unknown = JSON.parse(row.triggersJson);
        const validated = PracticeTriggersSchema.safeParse(parsedRaw);
        if (!validated.success) {
          throw new SqliteStateError("stored triggers_json is malformed");
        }
        const normalized = normalizePracticeTriggers(validated.data);
        if (normalized === undefined) {
          currentId = row.practiceId;
          currentMeta = undefined;
          currentPackNames = [];
          continue;
        }
        currentId = row.practiceId;
        currentMeta = {
          practiceId: row.practiceId,
          contentDigest: row.contentDigest,
          title: row.title,
          appliesWhen: row.appliesWhen,
          severity: row.severity,
          triggers: normalized,
        };
        currentPackNames = [row.packName];
      } else if (currentMeta !== undefined && !currentPackNames.includes(row.packName)) {
        currentPackNames.push(row.packName);
      }
    }
    flush();
    return results;
  } catch (error) {
    if (error instanceof SqliteStateError) throw error;
    throw new SqliteStateError("cannot read triggered Practice metadata", error);
  }
}

export function readLocalStoreSnapshot(
  database: LocalStoreDatabase,
): LocalStoreSnapshot | undefined {
  try {
    return database.transaction(() => {
      const metadata = readStoreMetadata(database);
      if (metadata === undefined) return undefined;
      return {
        metadata,
        activePacks: readActivePackEntries(database),
        effectivePractices: materializeEffectivePractices(database, metadata),
      };
    });
  } catch (error) {
    if (error instanceof SqliteStateError) throw error;
    throw new SqliteStateError("cannot read a consistent LocalStore snapshot", error);
  }
}
