export { createVectorExecution } from "./profile";
export {
  SEMANTIC_NORMALIZATION,
  hashEmbeddingText,
  type EmbeddingBatch,
  type EmbeddingPort,
  type EncodingContract,
  type VectorEncodingIdentity,
} from "./encoding";
export {
  resolveVectorRetrievalMethod,
  VECTOR_RETRIEVAL_METHOD_IDS,
  DEFAULT_VECTOR_RETRIEVAL_METHOD_ID,
  isVectorRetrievalMethodId,
} from "./methods/catalog";
export type {
  DocumentProjection,
  DocumentProjectionId,
  DocumentProjectionRecipe,
} from "./projections/types";
export type {
  QueryExecutionRecipe,
  VectorPracticeScorer,
  VectorRetrievalMethod,
  VectorRetrievalMethodId,
} from "./methods/types";
export type {
  EmbeddingInput,
  PracticeVectorProjection,
  DocumentVector,
  QueryEmbeddingInput,
  QueryVector,
} from "./representation";
export {
  SemanticEmbeddingError,
  SemanticIndexIncompatibleError,
  SemanticIndexError,
  SemanticIndexNotReadyError,
  SemanticIndexQueryError,
  SemanticIndexSnapshotChangedError,
} from "./errors";
export { createSemanticQueryService } from "./query-service";
export { assembleSemanticArtifactResult, searchSemanticArtifact } from "./read";
export { SEMANTIC_INDEX_VERSION } from "./index/metadata";
export type { EmbeddingProfile, VectorExecution } from "./profile";
export type {
  SemanticQueryDependencies,
  SemanticQueryResult,
  SemanticQueryService,
} from "./query-service";
export type {
  SemanticIndexMetadata,
  SemanticIndexState,
  SemanticIndexStatus,
} from "./index/metadata";
