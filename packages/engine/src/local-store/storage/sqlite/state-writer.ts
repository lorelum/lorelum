import { eq, inArray } from "drizzle-orm";

import type { EffectivePractice, RevisionDelta } from "../../model";
import type { InstalledPackManifestEntry } from "../manifest/manifest-store";
import {
  activePacks,
  effectivePractices,
  effectiveRevisionLog,
  localStoreMetadata,
  practiceSources,
} from "../../../persistence/schemas/local-store";
import type { LocalStoreDatabase } from "../../../persistence/schemas/database-types";
import { SqliteStateError } from "../errors";
import { LOCAL_STORE_SCHEMA_VERSION } from "./migrations";
import { appendEffectiveRevisionLog } from "./revision-log";

export interface DerivedStoreState {
  readonly generation: number;
  readonly effectiveRevision: number;
  readonly activePacks: readonly InstalledPackManifestEntry[];
  readonly effectivePractices: readonly EffectivePractice[];
  readonly revisionLogDelta?: RevisionDelta | undefined;
  readonly clearRevisionLog?: boolean | undefined;
}

export interface IncrementalDerivedStoreState extends DerivedStoreState {
  readonly activePackMutation:
    | { readonly kind: "upsert"; readonly entry: InstalledPackManifestEntry }
    | { readonly kind: "remove"; readonly packName: string };
  readonly affectedPracticeIds: readonly string[];
}

function packRowValues(entry: InstalledPackManifestEntry) {
  return {
    packName: entry.packName,
    packVersion: entry.packVersion,
    artifactDigest: entry.artifactDigest,
    storageKey: entry.storageKey,
    installedAt: entry.installedAt,
    description: entry.description ?? null,
    appliesToJson: entry.appliesTo === undefined ? null : JSON.stringify(entry.appliesTo),
    updateSourceJson: entry.updateSource === undefined ? null : JSON.stringify(entry.updateSource),
  };
}

function insertEffectivePracticeRows(
  database: LocalStoreDatabase,
  practices: readonly EffectivePractice[],
  revisionFor: (practice: EffectivePractice) => number,
): void {
  if (practices.length === 0) return;
  const practiceRows = practices.map((effective) => {
    const practice = effective.practice;
    return {
      practiceId: effective.practiceId,
      contentDigest: effective.contentDigest,
      canonicalContent: effective.canonicalContent,
      title: practice.title,
      stage: practice.stage,
      techStackJson: JSON.stringify(practice.tech_stack),
      appliesWhen: practice.applies_when,
      severity: practice.severity ?? "warn",
      triggersJson: practice.triggers === undefined ? null : JSON.stringify(practice.triggers),
      effectiveRevision: revisionFor(effective),
    };
  });
  const sourceRows: {
    readonly packName: string;
    readonly practiceId: string;
    readonly contentDigest: string;
    readonly sourcePath: string;
  }[] = [];
  for (const effective of practices) {
    for (const source of effective.sources) {
      sourceRows.push({
        packName: source.packName,
        practiceId: source.practiceId,
        contentDigest: source.contentDigest,
        sourcePath: source.sourcePath,
      });
    }
  }
  // Chunk inserts safely below SQLite's 32,766 variable limit (10 cols × 500 = 5,000).
  for (let start = 0; start < practiceRows.length; start += 500) {
    database
      .insert(effectivePractices)
      .values(practiceRows.slice(start, start + 500))
      .run();
  }
  for (let start = 0; start < sourceRows.length; start += 1000) {
    database
      .insert(practiceSources)
      .values(sourceRows.slice(start, start + 1000))
      .run();
  }
}

function writeRevisionRecords(database: LocalStoreDatabase, state: DerivedStoreState): void {
  if (state.clearRevisionLog === true) {
    database.delete(effectiveRevisionLog).run();
  }
  if (state.revisionLogDelta !== undefined) {
    appendEffectiveRevisionLog(database, state.effectiveRevision, state.revisionLogDelta);
  }
}

/** Replaces SQLite's LocalStore state in one atomic transaction (used by reindex). */
export function writeDerivedState(database: LocalStoreDatabase, state: DerivedStoreState): void {
  try {
    database.transaction(() => {
      database.delete(practiceSources).run();
      database.delete(effectivePractices).run();
      database.delete(activePacks).run();
      database.delete(localStoreMetadata).run();

      for (const pack of state.activePacks) {
        database.insert(activePacks).values(packRowValues(pack)).run();
      }

      insertEffectivePracticeRows(
        database,
        state.effectivePractices,
        () => state.effectiveRevision,
      );

      database
        .insert(localStoreMetadata)
        .values({
          singleton: 1,
          schemaVersion: LOCAL_STORE_SCHEMA_VERSION,
          installedPacksGeneration: state.generation,
          effectiveRevision: state.effectiveRevision,
        })
        .run();

      writeRevisionRecords(database, state);
    });
  } catch (error) {
    if (error instanceof SqliteStateError) throw error;
    throw new SqliteStateError("cannot write LocalStore derived state", error);
  }
}

function rowRevisions(
  database: LocalStoreDatabase,
  ids: readonly string[],
): ReadonlyMap<string, number> {
  if (ids.length === 0) return new Map();
  const rows = database
    .select({
      practiceId: effectivePractices.practiceId,
      effectiveRevision: effectivePractices.effectiveRevision,
    })
    .from(effectivePractices)
    .where(inArray(effectivePractices.practiceId, ids))
    .all();
  return new Map(rows.map((row) => [row.practiceId, row.effectiveRevision]));
}

/** Apply one incremental lifecycle mutation inside a single SQLite write transaction. */
export function applyIncrementalDerivedState(
  database: LocalStoreDatabase,
  state: IncrementalDerivedStoreState,
): void {
  const affectedIds = [...new Set(state.affectedPracticeIds)];
  try {
    database.transaction(() => {
      const priorRevisions = rowRevisions(database, affectedIds);
      if (state.activePackMutation.kind === "upsert") {
        const values = packRowValues(state.activePackMutation.entry);
        database
          .insert(activePacks)
          .values(values)
          .onConflictDoUpdate({
            target: activePacks.packName,
            set: {
              packVersion: values.packVersion,
              artifactDigest: values.artifactDigest,
              storageKey: values.storageKey,
              installedAt: values.installedAt,
              description: values.description,
              appliesToJson: values.appliesToJson,
              updateSourceJson: values.updateSourceJson,
            },
          })
          .run();
      }

      if (affectedIds.length > 0) {
        database
          .delete(practiceSources)
          .where(inArray(practiceSources.practiceId, affectedIds))
          .run();
        database
          .delete(effectivePractices)
          .where(inArray(effectivePractices.practiceId, affectedIds))
          .run();
      }

      if (state.activePackMutation.kind === "remove") {
        database
          .delete(activePacks)
          .where(eq(activePacks.packName, state.activePackMutation.packName))
          .run();
      }

      const changedIds = new Set(
        state.revisionLogDelta === undefined
          ? []
          : [...state.revisionLogDelta.added, ...state.revisionLogDelta.changed],
      );
      insertEffectivePracticeRows(database, state.effectivePractices, (effective) => {
        const rowRevision = changedIds.has(effective.practiceId)
          ? state.effectiveRevision
          : priorRevisions.get(effective.practiceId);
        if (rowRevision === undefined) {
          throw new SqliteStateError("unchanged Effective Practice has no prior revision");
        }
        return rowRevision;
      });

      database
        .insert(localStoreMetadata)
        .values({
          singleton: 1,
          schemaVersion: LOCAL_STORE_SCHEMA_VERSION,
          installedPacksGeneration: state.generation,
          effectiveRevision: state.effectiveRevision,
        })
        .onConflictDoUpdate({
          target: localStoreMetadata.singleton,
          set: {
            schemaVersion: LOCAL_STORE_SCHEMA_VERSION,
            installedPacksGeneration: state.generation,
            effectiveRevision: state.effectiveRevision,
          },
        })
        .run();

      writeRevisionRecords(database, state);
    });
  } catch (error) {
    if (error instanceof SqliteStateError) throw error;
    throw new SqliteStateError("cannot incrementally write LocalStore derived state", error);
  }
}
