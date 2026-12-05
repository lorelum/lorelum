import {
  DEFAULT_VECTOR_RETRIEVAL_METHOD_ID,
  isVectorRetrievalMethodId,
} from "@lorelum/engine/vector-methods";
import type { VectorRetrievalMethodId } from "@lorelum/engine";
import { BackendRemoteError } from "./errors";
import type { QueryRanking } from "../modules/query/model";

/** Method selection is domain input, so invalid IDs use the existing usage error. */
export function resolveRequestedRetrievalMethod(value: unknown): VectorRetrievalMethodId {
  if (value === undefined) return DEFAULT_VECTOR_RETRIEVAL_METHOD_ID;
  if (!isVectorRetrievalMethodId(value)) throw new BackendRemoteError("usage.invalid");
  return value;
}

export function resolveRequestedQueryRanking(query: {
  readonly retrievalMethod?: unknown;
  readonly ranking?: unknown;
}): QueryRanking {
  if (query.ranking === undefined) return query.retrievalMethod === undefined ? "rrf60" : "vector";
  if (query.ranking === "vector") return "vector";
  if (query.ranking === "rrf60" && query.retrievalMethod !== "single-vector") return "rrf60";
  throw new BackendRemoteError("usage.invalid");
}
