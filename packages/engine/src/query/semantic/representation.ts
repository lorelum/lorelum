export interface EmbeddingInput {
  readonly inputKey: string;
  readonly channel: string;
  readonly ordinal: number;
  readonly text: string;
  /** Pure text content hash used for model-level vector caching across projections and ordinals. */
  readonly textDigest: string;
  /** Projection-bound input identity persisted in semantic index/progress rows. */
  readonly inputDigest: string;
}

export interface PracticeVectorProjection {
  readonly practiceId: string;
  readonly contentDigest: string;
  readonly inputs: readonly EmbeddingInput[];
}

export interface DocumentVector {
  readonly inputKey: string;
  readonly channel: string;
  readonly ordinal: number;
  readonly embedding: Float32Array;
}

export interface QueryEmbeddingInput {
  readonly inputKey: string;
  readonly text: string;
  readonly weight: number;
}

export interface QueryVector {
  readonly inputKey: string;
  readonly embedding: Float32Array;
  readonly weight: number;
}
