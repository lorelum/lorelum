import { countDistinct, eq, inArray, sql } from "drizzle-orm";

import type { SqliteConnection } from "../../../persistence/database/connection";
import { migrateSqlite } from "../../../persistence/database/migrator";
import {
  projectSemanticIndexDatabaseDefinition,
  type SqliteDatabaseDefinition,
} from "../../../persistence/definitions";
import {
  semanticIndexMetadata,
  semanticVectors,
} from "../../../persistence/schemas/semantic-index";
import { SemanticEmbeddingError, SemanticIndexError } from "../errors";
import type { DocumentVector, PracticeVectorProjection } from "../representation";
import { SEMANTIC_INDEX_VERSION, type SemanticIndexMetadata } from "./metadata";

export type SemanticIndexConnection = SqliteConnection<
  typeof projectSemanticIndexDatabaseDefinition.schema
>;
export type SemanticIndexDatabaseDefinition = SqliteDatabaseDefinition<
  typeof projectSemanticIndexDatabaseDefinition.schema
>;

interface MetadataRow {
  readonly indexVersion: number;
  readonly rootBinding: string;
  readonly generation: number;
  readonly effectiveRevision: number;
  readonly manifestDigest: string;
  readonly profileId: string;
  readonly encodingId: string;
  readonly dimensions: number;
  readonly documentProjectionVersion: number;
  readonly normalization: string;
  readonly vectorCount: number;
}

export interface StoredVectorInputRow {
  readonly practiceId: string;
  readonly inputKey: string;
  readonly channel: string;
  readonly ordinal: number;
  readonly contentDigest: string;
  readonly inputDigest: string;
  readonly vectorBytes: number;
}

export interface StoredVectorRow extends StoredVectorInputRow {
  readonly vector: Uint8Array;
}

export interface SemanticIndexVector extends DocumentVector {
  readonly contentDigest: string;
  readonly inputDigest: string;
}

const DIGEST = /^[a-f0-9]{64}$/;
/** 7 columns × 500 rows = 3,500 params, safely under SQLite's 32,766 variable limit. */
const INSERT_CHUNK_SIZE = 500;

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function metadataFromRow(row: MetadataRow | undefined): SemanticIndexMetadata {
  if (row === undefined) {
    throw new SemanticIndexError("Semantic index metadata is missing");
  }
  if (
    !positiveInteger(row.indexVersion) ||
    !positiveInteger(row.generation) ||
    !positiveInteger(row.effectiveRevision) ||
    !DIGEST.test(row.profileId) ||
    !DIGEST.test(row.encodingId) ||
    !positiveInteger(row.dimensions) ||
    row.dimensions === 0 ||
    !positiveInteger(row.documentProjectionVersion) ||
    row.documentProjectionVersion === 0 ||
    row.normalization !== "l2" ||
    !positiveInteger(row.vectorCount)
  ) {
    throw new SemanticIndexError("Semantic index metadata is invalid");
  }
  return row as SemanticIndexMetadata;
}

function vectorBlob(vector: Float32Array): Buffer {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
}

/** Zero-copy Float32Array view when 4-byte aligned, single-copy fallback otherwise. */
export function vectorViewFromBlob(value: unknown, dimensions: number): Float32Array {
  const expectedBytes = dimensions * Float32Array.BYTES_PER_ELEMENT;
  if (!(value instanceof Uint8Array) || value.byteLength !== expectedBytes) {
    throw new SemanticIndexError("Semantic index vector blob is invalid");
  }
  if (value.byteOffset % Float32Array.BYTES_PER_ELEMENT === 0) {
    return new Float32Array(value.buffer, value.byteOffset, dimensions);
  }
  const copy = value.buffer.slice(value.byteOffset, value.byteOffset + expectedBytes);
  return new Float32Array(copy);
}

/** Validate finite + L2-normalized Float32Array in place without copying. */
function validateFloat32Vector(vector: Float32Array, dimensions: number): void {
  if (vector.length !== dimensions) {
    throw new SemanticIndexError("Semantic index vector blob is invalid");
  }
  let squaredLength = 0;
  for (let i = 0; i < vector.length; i++) {
    const item = vector[i]!;
    if (!Number.isFinite(item)) throw new SemanticIndexError("Semantic index vector is not finite");
    squaredLength += item * item;
  }
  if (Math.abs(Math.sqrt(squaredLength) - 1) >= 0.001) {
    throw new SemanticIndexError("Semantic index vector is not L2-normalized");
  }
}

function validateInputIdentity(row: StoredVectorInputRow): void {
  if (
    row.practiceId.length === 0 ||
    row.inputKey.length === 0 ||
    row.channel.length === 0 ||
    !positiveInteger(row.ordinal) ||
    !DIGEST.test(row.contentDigest) ||
    !DIGEST.test(row.inputDigest)
  ) {
    throw new SemanticIndexError("Semantic index input identity is invalid");
  }
}

function metadataRow(connection: SemanticIndexConnection): MetadataRow | undefined {
  return connection.orm
    .select({
      indexVersion: semanticIndexMetadata.indexVersion,
      rootBinding: semanticIndexMetadata.rootBinding,
      generation: semanticIndexMetadata.generation,
      effectiveRevision: semanticIndexMetadata.effectiveRevision,
      manifestDigest: semanticIndexMetadata.manifestDigest,
      profileId: semanticIndexMetadata.profileId,
      encodingId: semanticIndexMetadata.encodingId,
      dimensions: semanticIndexMetadata.dimensions,
      documentProjectionVersion: semanticIndexMetadata.documentProjectionVersion,
      normalization: semanticIndexMetadata.normalization,
      vectorCount: semanticIndexMetadata.vectorCount,
    })
    .from(semanticIndexMetadata)
    .where(eq(semanticIndexMetadata.singleton, 1))
    .get();
}

function countPractices(connection: SemanticIndexConnection): number {
  const row = connection.orm
    .select({ total: countDistinct(semanticVectors.practiceId) })
    .from(semanticVectors)
    .get();
  return row?.total ?? 0;
}

function buildInsertRows(
  documents: readonly PracticeVectorProjection[],
  vectors: readonly (readonly Float32Array[])[],
  dimensions: number,
) {
  const rows: {
    readonly practiceId: string;
    readonly inputKey: string;
    readonly channel: string;
    readonly ordinal: number;
    readonly contentDigest: string;
    readonly inputDigest: string;
    readonly vector: Buffer;
  }[] = [];
  for (let d = 0; d < documents.length; d++) {
    const document = documents[d]!;
    const documentVectors = vectors[d];
    if (documentVectors === undefined || documentVectors.length !== document.inputs.length) {
      throw new SemanticIndexError("Semantic index view vector counts differ");
    }
    for (let v = 0; v < document.inputs.length; v++) {
      const view = document.inputs[v]!;
      const vector = documentVectors[v]!;
      try {
        validateFloat32Vector(vector, dimensions);
      } catch (error) {
        if (error instanceof SemanticIndexError) {
          throw new SemanticEmbeddingError(error.message, { cause: error });
        }
        throw error;
      }
      rows.push({
        practiceId: document.practiceId,
        inputKey: view.inputKey,
        channel: view.channel,
        ordinal: view.ordinal,
        contentDigest: document.contentDigest,
        inputDigest: view.inputDigest,
        vector: vectorBlob(vector),
      });
    }
  }
  return rows;
}

function insertVectorRowsChunked(
  connection: SemanticIndexConnection,
  rows: ReturnType<typeof buildInsertRows>,
): void {
  for (let start = 0; start < rows.length; start += INSERT_CHUNK_SIZE) {
    connection.orm
      .insert(semanticVectors)
      .values(rows.slice(start, start + INSERT_CHUNK_SIZE))
      .run();
  }
}

export function initializeSemanticIndex(
  connection: SemanticIndexConnection,
  metadata: SemanticIndexMetadata,
  documents: readonly PracticeVectorProjection[],
  vectors: readonly (readonly Float32Array[])[],
  definition: SemanticIndexDatabaseDefinition = projectSemanticIndexDatabaseDefinition,
): void {
  if (documents.length !== vectors.length || metadata.vectorCount !== documents.length) {
    throw new SemanticIndexError("Semantic index Practice count differs from its documents");
  }
  try {
    migrateSqlite(connection, definition);
    const rows = buildInsertRows(documents, vectors, metadata.dimensions);
    connection.orm.transaction(() => {
      connection.orm
        .insert(semanticIndexMetadata)
        .values({ singleton: 1, ...metadata })
        .run();
      insertVectorRowsChunked(connection, rows);
    });
  } catch (error) {
    if (error instanceof SemanticIndexError || error instanceof SemanticEmbeddingError) throw error;
    throw new SemanticIndexError("Cannot initialize semantic SQLite index", { cause: error });
  }
}

/** Bulk-read all input identities + BLOB byte lengths (without copying vector BLOBs) for progress resume. */
export function readAllSemanticIndexInputs(
  connection: SemanticIndexConnection,
): readonly StoredVectorInputRow[] {
  try {
    return connection.orm
      .select({
        practiceId: semanticVectors.practiceId,
        inputKey: semanticVectors.inputKey,
        channel: semanticVectors.channel,
        ordinal: semanticVectors.ordinal,
        contentDigest: semanticVectors.contentDigest,
        inputDigest: semanticVectors.inputDigest,
        vectorBytes: sql<number>`length(${semanticVectors.vector})`,
      })
      .from(semanticVectors)
      .all();
  } catch (error) {
    throw new SemanticIndexError("Cannot read semantic index inputs", { cause: error });
  }
}

/**
 * Stream stored vector rows ordered by practiceId in O(1) memory.
 * Uses bun:sqlite's `.iterate()` directly because Drizzle's bun-sqlite adapter
 * only offers `.all()`, which would buffer every vector BLOB in memory at once.
 */
export function iterateSemanticIndexVectorRows(
  connection: SemanticIndexConnection,
): IterableIterator<StoredVectorRow> {
  try {
    return connection.client
      .query(
        "SELECT practice_id AS practiceId, input_key AS inputKey, channel, ordinal, content_digest AS contentDigest, input_digest AS inputDigest, vector FROM semantic_vectors ORDER BY practice_id ASC, ordinal ASC",
      )
      .iterate() as IterableIterator<StoredVectorRow>;
  } catch (error) {
    throw new SemanticIndexError("Cannot read semantic index vectors", { cause: error });
  }
}

/** Insert or replace vector rows and update metadata in one transaction. */
export function applySemanticIndexChanges(
  connection: SemanticIndexConnection,
  target: SemanticIndexMetadata,
  removedPracticeIds: readonly string[],
  documents: readonly PracticeVectorProjection[],
  vectors: readonly (readonly Float32Array[])[],
): SemanticIndexMetadata {
  if (documents.length !== vectors.length) {
    throw new SemanticIndexError("Semantic index document and vector counts differ");
  }
  const removed = [...new Set(removedPracticeIds)];
  let written: SemanticIndexMetadata | undefined;
  try {
    const rows = buildInsertRows(documents, vectors, target.dimensions);
    connection.orm.transaction(() => {
      if (removed.length > 0) {
        connection.orm
          .delete(semanticVectors)
          .where(inArray(semanticVectors.practiceId, removed))
          .run();
      }
      insertVectorRowsChunked(connection, rows);
      written = { ...target, vectorCount: countPractices(connection) };
      connection.orm
        .update(semanticIndexMetadata)
        .set(written)
        .where(eq(semanticIndexMetadata.singleton, 1))
        .run();
    });
    if (written === undefined) {
      throw new SemanticIndexError("Semantic index metadata was not updated");
    }
    return written;
  } catch (error) {
    if (error instanceof SemanticIndexError || error instanceof SemanticEmbeddingError) throw error;
    throw new SemanticIndexError("Cannot update semantic SQLite index", { cause: error });
  }
}

export function readSemanticIndexMetadata(
  connection: SemanticIndexConnection,
): SemanticIndexMetadata {
  try {
    return metadataFromRow(metadataRow(connection));
  } catch (error) {
    if (error instanceof SemanticIndexError) throw error;
    throw new SemanticIndexError("Cannot read semantic SQLite index metadata", { cause: error });
  }
}

/** Explicit deep audit (not for query or per-batch hot paths). */
export function verifySemanticIndexIntegrity(connection: SemanticIndexConnection): void {
  try {
    // SQLite integrity_check is an engine-level diagnostic outside Drizzle CRUD.
    const rows = connection.client.query("PRAGMA integrity_check").all() as unknown[];
    if (
      rows.length !== 1 ||
      typeof rows[0] !== "object" ||
      rows[0] === null ||
      !("integrity_check" in rows[0]) ||
      rows[0].integrity_check !== "ok"
    ) {
      throw new SemanticIndexError("Semantic SQLite index integrity check failed");
    }
    const metadata = readSemanticIndexMetadata(connection);
    if (metadata.indexVersion !== SEMANTIC_INDEX_VERSION) {
      throw new SemanticIndexError("Semantic index version is incompatible");
    }
    let rowCount = 0;
    let practiceCount = 0;
    let lastPracticeId: string | undefined;
    for (const row of iterateSemanticIndexVectorRows(connection)) {
      validateInputIdentity(row);
      validateFloat32Vector(
        vectorViewFromBlob(row.vector, metadata.dimensions),
        metadata.dimensions,
      );
      rowCount += 1;
      if (row.practiceId !== lastPracticeId) {
        lastPracticeId = row.practiceId;
        practiceCount += 1;
      }
    }
    if (practiceCount !== metadata.vectorCount) {
      throw new SemanticIndexError("Semantic index Practice count is inconsistent");
    }
    if (rowCount < practiceCount) {
      throw new SemanticIndexError("Semantic index contains a Practice without a vector view");
    }
  } catch (error) {
    if (error instanceof SemanticIndexError) throw error;
    throw new SemanticIndexError("Cannot verify semantic SQLite index", { cause: error });
  }
}
