import type { EffectivePractice, StorageRoot, StoreSnapshotIdentity } from "../../local-store";
import { InvalidQueryRequestError } from "../errors";
import { FUSION_BRANCH_LIMIT, fuseRrf60 } from "../rank-fusion";
import { parseQueryRequest } from "../request";
import {
  DEFAULT_RERANK_CANDIDATE_WIDTH,
  formatRerankCard,
  resolveRerankedSelection,
  type RerankOptions,
} from "../rerank";
import {
  queryPracticesById,
  resolveQueryCandidates,
  summarizeQueryPractices,
  type QueryPractice,
} from "../result";
import type { QueryHit, QueryRequest } from "../types";
import type { EmbeddingPort } from "./encoding";
import { SemanticIndexIncompatibleError, SemanticIndexQueryError } from "./errors";
import type { SemanticIndexDatabaseDefinition } from "./index/database";
import { openSemanticIndexReaderAt, type SemanticIndexPaths } from "./index/reader";
import type { VectorExecution } from "./profile";
import { searchSemanticArtifact } from "./read";

export interface SemanticQueryResult {
  readonly mode: "semantic";
  readonly profileId: string;
  readonly coverage: "complete" | "partial";
  readonly results: readonly QueryHit[];
  readonly emptyReason?: "corpus-empty";
}

export interface SemanticQueryService {
  query(root: StorageRoot, request: QueryRequest): Promise<SemanticQueryResult>;
}

export interface SemanticQueryDependencies {
  readonly execution: VectorExecution;
  readonly embedding: EmbeddingPort;
  readonly paths: (root: StorageRoot, profileId: string) => SemanticIndexPaths;
  readonly definition?: SemanticIndexDatabaseDefinition;
  readonly identity: StoreSnapshotIdentity;
  readonly practices: readonly EffectivePractice[];
}

export interface CompleteKeywordCandidates {
  readonly candidates: readonly QueryPractice[];
  readonly scores?: ReadonlyMap<string, number>;
}

type ReadCompleteKeywordCandidates = (
  request: Required<QueryRequest>,
  byId: ReadonlyMap<string, EffectivePractice>,
) => Promise<readonly QueryPractice[] | CompleteKeywordCandidates>;

interface SemanticQueryExecution {
  readonly result: SemanticQueryResult;
  readonly candidateIds: readonly string[];
}

function sameIdentity(
  left: Pick<
    StoreSnapshotIdentity,
    "rootBinding" | "generation" | "effectiveRevision" | "manifestDigest"
  >,
  right: StoreSnapshotIdentity,
): boolean {
  return (
    left.rootBinding === right.rootBinding &&
    left.generation === right.generation &&
    left.effectiveRevision === right.effectiveRevision &&
    left.manifestDigest === right.manifestDigest
  );
}

async function executeSemanticQuery(
  dependencies: SemanticQueryDependencies,
  root: StorageRoot,
  request: Required<QueryRequest>,
  candidateCap?: number,
  readKeyword?: ReadCompleteKeywordCandidates,
  rerankOptions?: RerankOptions,
): Promise<SemanticQueryExecution> {
  const { execution, embedding, paths, definition, identity, practices } = dependencies;
  const { profile } = execution;
  const reader = await openSemanticIndexReaderAt(
    paths(root, profile.profileId),
    profile,
    definition,
  );
  try {
    if (!sameIdentity(reader.metadata, identity)) {
      throw new SemanticIndexIncompatibleError(
        "Semantic index does not match the current snapshot",
      );
    }
    const candidates = await searchSemanticArtifact({
      reader,
      execution,
      embedding,
      text: request.text,
      excludedPracticeIds: new Set(),
    });
    const byId = queryPracticesById(practices);
    const fuse = readKeyword !== undefined;
    const rerankWidth =
      rerankOptions === undefined
        ? 0
        : Math.max(1, rerankOptions.candidateWidth ?? DEFAULT_RERANK_CANDIDATE_WIDTH);
    const stage1Limit =
      rerankOptions === undefined ? request.limit : Math.max(request.limit, rerankWidth);
    const resolveLimit = Math.max(fuse ? FUSION_BRANCH_LIMIT : stage1Limit, candidateCap ?? 0);
    const vector = resolveQueryCandidates(
      byId,
      candidates,
      (message) => new SemanticIndexQueryError(message),
      resolveLimit,
    );
    let stage1: readonly QueryPractice[] = vector.slice(0, stage1Limit);
    if (fuse && vector.length > 0) {
      const keywordResult = await readKeyword(
        { text: request.text, limit: FUSION_BRANCH_LIMIT },
        byId,
      );
      const isScored = "candidates" in keywordResult;
      const keyword = isScored ? keywordResult.candidates : keywordResult;
      const keywordScores = isScored ? keywordResult.scores : undefined;
      stage1 = fuseRrf60(vector.slice(0, FUSION_BRANCH_LIMIT), keyword, stage1Limit, keywordScores);
    }
    let selected: readonly QueryPractice[] = stage1.slice(0, request.limit);
    if (rerankOptions !== undefined && stage1.length > 1) {
      const boundedPool = stage1.slice(0, rerankWidth);
      const rerankCandidates = boundedPool.map((practice, stage1Rank) =>
        Object.freeze({
          practice,
          stage1Rank,
          cardText: formatRerankCard(practice),
        }),
      );
      const reranked = await rerankOptions.reranker.rerank({
        query: request.text,
        candidates: rerankCandidates,
        limit: Math.min(request.limit, boundedPool.length),
      });
      selected = resolveRerankedSelection(stage1, reranked, request.limit);
    }
    const result: SemanticQueryResult = {
      mode: "semantic",
      profileId: profile.profileId,
      coverage: "complete",
      results: summarizeQueryPractices(selected),
    };
    const candidateIds = vector.map((entry) => entry.practice.id);
    return { result, candidateIds };
  } finally {
    reader.close();
  }
}

export function createSemanticQueryService(
  dependencies: SemanticQueryDependencies,
  readKeyword?: ReadCompleteKeywordCandidates,
  rerankOptions?: RerankOptions,
): SemanticQueryService {
  return {
    async query(root: StorageRoot, request: QueryRequest): Promise<SemanticQueryResult> {
      const parsed = parseQueryRequest(request);
      return (
        await executeSemanticQuery(
          dependencies,
          root,
          parsed,
          undefined,
          readKeyword,
          rerankOptions,
        )
      ).result;
    },
  };
}

/** Internal measurement seam for the benchmark harness. */
export function createSemanticCandidateTraceService(dependencies: SemanticQueryDependencies) {
  return {
    async query(
      root: StorageRoot,
      request: {
        readonly text: string;
        readonly candidateWidth: number;
        readonly resultLimit: number;
      },
    ): Promise<{ readonly candidateIds: readonly string[]; readonly finalIds: readonly string[] }> {
      const parsed = parseQueryRequest({ text: request.text, limit: request.resultLimit });
      if (request.candidateWidth < parsed.limit) {
        throw new InvalidQueryRequestError(
          "Semantic candidate width must be at least the result limit",
        );
      }
      const executed = await executeSemanticQuery(
        dependencies,
        root,
        parsed,
        request.candidateWidth,
      );
      return {
        candidateIds: executed.candidateIds,
        finalIds: executed.result.results.map((hit) => hit.practiceId),
      };
    },
  };
}
