import type { DocumentProjection } from "../projections/types";
import type { DocumentVector, QueryEmbeddingInput, QueryVector } from "../representation";

export type VectorRetrievalMethodId = "single-vector" | "multi-view-vector";

/**
 * In-memory query-time execution recipe. Never persisted in semantic index paths,
 * index metadata compatibility checks, or shared vector cache keys.
 */
export interface QueryExecutionRecipe {
  readonly methodId: VectorRetrievalMethodId;
  readonly queryVersion: number;
  readonly scoringVersion: number;
}

export interface VectorPracticeScorer {
  score(vectors: readonly DocumentVector[]): number;
}

export interface VectorRetrievalMethod {
  readonly methodId: VectorRetrievalMethodId;
  readonly documentProjection: DocumentProjection;
  readonly queryRecipe: QueryExecutionRecipe;
  projectQuery(text: string): readonly QueryEmbeddingInput[];
  prepareScorer(queries: readonly QueryVector[], dimensions: number): VectorPracticeScorer;
}
