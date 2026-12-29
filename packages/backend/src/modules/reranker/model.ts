import buildConfig from "../../../../../native/embedding/build-config.json";
import type { ModelDevice, PreparedEmbeddingResources } from "../embedding/model";

export const rerankerStates = [
  "disabled",
  "unloaded",
  "loading",
  "ready",
  "unloading",
  "failed",
] as const;
export type RerankerState = (typeof rerankerStates)[number];

export const DEFAULT_RERANKER_CANDIDATE_WIDTH = 15;

export const RERANKER_MODEL = Object.freeze({
  sha256: buildConfig.rerankerModel.sha256,
  bytes: buildConfig.rerankerModel.bytes,
  maxCandidates: 64,
});

export type PreparedRerankerResources = PreparedEmbeddingResources;

/** The reranker service owns admission/state; this handle owns one `--mode rerank` process lifetime. */
export interface RerankerRuntime {
  start(signal: AbortSignal, deadline: number): Promise<ModelDevice | void>;
  scoreBatch(query: string, docs: readonly string[], signal: AbortSignal): Promise<number[]>;
  stop(deadline: number): Promise<void>;
  readonly exited: Promise<void>;
}
