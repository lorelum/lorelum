import type { EffectivePractice, StorageRoot, StoreSnapshotIdentity } from "../../local-store";
import { InvalidQueryRequestError } from "../errors";
import { FUSION_BRANCH_LIMIT, fuseRrf60 } from "../rank-fusion";
import { parseQueryRequest } from "../request";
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

type ReadCompleteKeywordCandidates = (
  request: Required<QueryRequest>,
  byId: ReadonlyMap<string, EffectivePractice>,
) => Promise<readonly QueryPractice[]>;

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
    const resolveLimit = Math.max(fuse ? FUSION_BRANCH_LIMIT : request.limit, candidateCap ?? 0);
    const vector = resolveQueryCandidates(
      byId,
      candidates,
      (message) => new SemanticIndexQueryError(message),
      resolveLimit,
    );
    let selected: readonly QueryPractice[] = vector.slice(0, request.limit);
    if (fuse && vector.length > 0) {
      const keyword = await readKeyword({ text: request.text, limit: FUSION_BRANCH_LIMIT }, byId);
      selected = fuseRrf60(vector.slice(0, FUSION_BRANCH_LIMIT), keyword, request.limit);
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
): SemanticQueryService {
  return {
    async query(root: StorageRoot, request: QueryRequest): Promise<SemanticQueryResult> {
      const parsed = parseQueryRequest(request);
      return (await executeSemanticQuery(dependencies, root, parsed, undefined, readKeyword))
        .result;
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
