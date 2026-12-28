import { access } from "node:fs/promises";

import { openSqliteConnection } from "../../../persistence/database/connection";
import {
  projectSemanticIndexDatabaseDefinition,
  type SqliteDatabaseDefinition,
} from "../../../persistence/definitions";
import { semanticVectors } from "../../../persistence/schemas/semantic-index";
import {
  SemanticIndexError,
  SemanticIndexIncompatibleError,
  SemanticIndexNotReadyError,
  SemanticIndexQueryError,
} from "../errors";
import type { VectorPracticeScorer } from "../methods/types";
import type { EmbeddingProfile } from "../profile";
import type { DocumentVector } from "../representation";
import { decodeVectorView } from "../vector";
import {
  iterateSemanticIndexVectorRows,
  readSemanticIndexMetadata,
  type SemanticIndexConnection,
} from "./database";
import { isCompatibleMetadata, type SemanticIndexMetadata } from "./metadata";

export interface SemanticIndexPaths {
  readonly directory: string;
  readonly active: string;
  readonly writer: string;
}

export interface SemanticCandidate {
  readonly practiceId: string;
  readonly contentDigest: string;
  /** Internal score used only for deterministic ordering. */
  readonly similarity: number;
}

export interface SemanticIndexReader {
  readonly metadata: SemanticIndexMetadata;
  /** Whether at least one Practice remains eligible after the supplied exclusions. */
  hasEligibleVectors(excludedPracticeIds: ReadonlySet<string>): boolean;
  search(
    scorer: VectorPracticeScorer,
    excludedPracticeIds: ReadonlySet<string>,
  ): readonly SemanticCandidate[];
  close(): void;
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Single-scan streaming grouping & scoring over `semantic_vectors` (zero N+1, zero-copy views). */
function scoreCandidateRows(
  connection: SemanticIndexConnection,
  metadata: SemanticIndexMetadata,
  scorer: VectorPracticeScorer,
  excludedPracticeIds: ReadonlySet<string>,
): SemanticCandidate[] {
  const rows = iterateSemanticIndexVectorRows(connection);
  const candidates: SemanticCandidate[] = [];
  let currentId: string | undefined;
  let currentDigest = "";
  let views: DocumentVector[] = [];

  const flush = (): void => {
    if (currentId === undefined || views.length === 0) return;
    const similarity = scorer.score(views);
    if (!Number.isFinite(similarity)) {
      throw new SemanticIndexQueryError("Semantic Practice similarity is not finite");
    }
    candidates.push({ practiceId: currentId, contentDigest: currentDigest, similarity });
  };

  for (const row of rows) {
    if (excludedPracticeIds.size > 0 && excludedPracticeIds.has(row.practiceId)) continue;
    if (row.practiceId !== currentId) {
      flush();
      currentId = row.practiceId;
      currentDigest = row.contentDigest;
      views = [];
    } else if (row.contentDigest !== currentDigest) {
      throw new SemanticIndexQueryError("Semantic index views disagree on canonical content");
    }
    views.push({
      inputKey: row.inputKey,
      channel: row.channel,
      ordinal: row.ordinal,
      embedding: decodeVectorView(row.vector, metadata.dimensions),
    });
  }
  flush();

  candidates.sort((left, right) => {
    const scoreOrder = right.similarity - left.similarity;
    return scoreOrder === 0 ? compareCodeUnits(left.practiceId, right.practiceId) : scoreOrder;
  });
  return candidates;
}

/** Open one complete artifact at a caller-owned cache location in readonly mode. */
export async function openSemanticIndexReaderAt(
  paths: SemanticIndexPaths,
  profile: EmbeddingProfile,
  definition: SqliteDatabaseDefinition<
    typeof projectSemanticIndexDatabaseDefinition.schema
  > = projectSemanticIndexDatabaseDefinition,
): Promise<SemanticIndexReader> {
  const path = paths.active;
  try {
    await access(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      throw new SemanticIndexNotReadyError("Semantic index has not been built");
    }
    throw new SemanticIndexQueryError("Cannot access semantic SQLite index", { cause: error });
  }

  let connection: SemanticIndexConnection | undefined;
  try {
    connection = openSqliteConnection(path, definition.schema, { readonly: true });
    const metadata = readSemanticIndexMetadata(connection);
    if (!isCompatibleMetadata(metadata, profile, metadata.rootBinding)) {
      throw new SemanticIndexIncompatibleError("Semantic index does not match the active Profile");
    }
    const activeConnection = connection;
    let closed = false;
    return {
      metadata,
      hasEligibleVectors(excludedPracticeIds: ReadonlySet<string>) {
        if (closed) throw new SemanticIndexQueryError("Semantic index reader is closed");
        if (excludedPracticeIds.size === 0) return metadata.vectorCount > 0;
        const rows = activeConnection.orm
          .selectDistinct({ practiceId: semanticVectors.practiceId })
          .from(semanticVectors)
          .all();
        return rows.some((row) => !excludedPracticeIds.has(row.practiceId));
      },
      search(scorer, excludedPracticeIds) {
        if (closed) throw new SemanticIndexQueryError("Semantic index reader is closed");
        try {
          return scoreCandidateRows(activeConnection, metadata, scorer, excludedPracticeIds);
        } catch (error) {
          if (error instanceof SemanticIndexError && !(error instanceof SemanticIndexQueryError)) {
            throw new SemanticIndexQueryError(error.message, { cause: error });
          }
          throw error;
        }
      },
      close() {
        closed = true;
        activeConnection.close();
      },
    };
  } catch (error) {
    try {
      connection?.close();
    } catch {
      // Preserve the original index failure.
    }
    if (
      error instanceof SemanticIndexNotReadyError ||
      error instanceof SemanticIndexIncompatibleError ||
      error instanceof SemanticIndexQueryError
    ) {
      throw error;
    }
    if (error instanceof SemanticIndexError) {
      throw new SemanticIndexQueryError(error.message, { cause: error });
    }
    throw new SemanticIndexQueryError("Cannot open semantic SQLite index", { cause: error });
  }
}
