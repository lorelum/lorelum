import type { StorageRoot } from "../../local-store";
import { projectSemanticIndexDatabaseDefinition } from "../../persistence/definitions";
import { InvalidQueryRequestError } from "../errors";
import { readContentAddressedKeywordScoredCandidates } from "../keyword/content-addressed-query";
import type { RerankOptions } from "../rerank";
import type { EmbeddingPort, VectorExecution } from "../semantic";
import {
  createSemanticCandidateTraceService,
  createSemanticQueryService,
  type SemanticQueryDependencies,
  type SemanticQueryService,
} from "../semantic/query-service";
import { contentSemanticIndexPaths, type ContentAddressedCorpus } from "./cache";

export interface ContentAddressedSemanticServices {
  /** Opaque virtual root. Its path is never used for cache location or source discovery. */
  readonly root: StorageRoot;
  readonly query: SemanticQueryService;
}

function queryDependencies(
  snapshot: ContentAddressedCorpus,
  cacheRoot: string,
  execution: VectorExecution,
  embedding: EmbeddingPort,
): SemanticQueryDependencies {
  const identity = {
    rootBinding: `content-addressed:${snapshot.indexCorpusDigest}`,
    generation: 0,
    effectiveRevision: 0,
    manifestDigest: snapshot.indexCorpusDigest,
  };
  return {
    execution,
    embedding,
    paths: (_root, profileId) => contentSemanticIndexPaths(cacheRoot, snapshot, profileId),
    definition: projectSemanticIndexDatabaseDefinition,
    identity,
    practices: snapshot.practices,
  };
}

/**
 * Bind semantic SQLite query execution to one immutable, content-addressed corpus snapshot.
 */
export function createContentAddressedSemanticServices(
  snapshot: ContentAddressedCorpus,
  cacheRoot: string,
  execution: VectorExecution,
  embedding: EmbeddingPort,
  ranking: "vector" | "rrf60" = "vector",
  sourceSlotId?: string,
  rerankOptions?: RerankOptions,
): ContentAddressedSemanticServices {
  if (ranking === "rrf60" && execution.profile.methodId !== "multi-view-vector") {
    throw new InvalidQueryRequestError("RRF60 requires multi-view-vector retrieval");
  }
  const deps = queryDependencies(snapshot, cacheRoot, execution, embedding);
  const query = createSemanticQueryService(
    deps,
    ranking === "rrf60"
      ? (request, byId) =>
          readContentAddressedKeywordScoredCandidates(
            snapshot,
            cacheRoot,
            request,
            byId,
            sourceSlotId,
          )
      : undefined,
    rerankOptions,
  );
  return { root: { rootPath: "content-addressed-artifact" }, query };
}

/** Internal measurement seam for the benchmark harness. */
export function createContentAddressedSemanticCandidateTraceService(
  snapshot: ContentAddressedCorpus,
  cacheRoot: string,
  execution: VectorExecution,
  embedding: EmbeddingPort,
) {
  return createSemanticCandidateTraceService(
    queryDependencies(snapshot, cacheRoot, execution, embedding),
  );
}
