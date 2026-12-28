import type { EffectivePractice } from "../local-store";
import type { QueryCandidateIdentity, QueryPractice } from "./result";

/** Default Stage-1 candidate pool width passed to a Stage-2 reranker when attached. */
export const DEFAULT_RERANK_CANDIDATE_WIDTH = 15;
export const RERANK_STAGE2_WEIGHT = 3;
export const RERANK_STAGE1_WEIGHT = 1;
export const RERANK_BLEND_K = 10;

export interface RerankCandidate {
  readonly practice: QueryPractice;
  /** Zero-based position produced by Stage-1 retrieval. */
  readonly stage1Rank: number;
  /** Compact, deterministic structured summary fed to Stage-2 cross-encoders. */
  readonly cardText: string;
}

export interface RerankRequest {
  readonly query: string;
  readonly candidates: readonly RerankCandidate[];
  readonly limit: number;
}

/**
 * Optional Stage-2 reranking seam owned by Engine.
 * Implementations (e.g. a local cross-encoder adapter in Backend) receive canonical
 * Stage-1 candidates and return the final ordered Practices up to `limit`.
 */
export interface QueryRerankerPort {
  rerank(request: RerankRequest): Promise<readonly QueryPractice[]>;
}

export interface RerankOptions {
  readonly reranker: QueryRerankerPort;
  readonly candidateWidth?: number;
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Format one canonical Practice into a compact applicability card for cross-encoder reranking.
 * Includes Pack scope, tech_stack, stage, title, applies_when, and anti-pattern trigger names.
 */
export function formatRerankCard(effective: EffectivePractice): string {
  const { practice } = effective;
  const packNames = [...new Set(effective.sources.map((source) => source.packName))].join(", ");
  const stacks = practice.tech_stack.join(", ");
  const antiPatternNames = practice.anti_patterns?.map((item) => item.name).join("; ") ?? "";
  return [
    `Pack: ${packNames} | Stack: ${stacks} | Stage: ${practice.stage}`,
    `Title: ${practice.title}`,
    `Applies when: ${practice.applies_when}`,
    ...(antiPatternNames.length > 0 ? [`Anti-patterns: ${antiPatternNames}`] : []),
  ].join("\n");
}

/**
 * Combine Stage-2 reranker order with Stage-1 retrieval order using weighted RRF (default 3:1).
 * Preserves deterministic tie-breaking by rerank rank, Stage-1 rank, and Practice ID.
 */
export function blendRerankWithStage1<T extends QueryCandidateIdentity>(
  stage1Order: readonly T[],
  rerankedOrder: readonly T[],
  limit: number,
): readonly T[] {
  if (rerankedOrder.length === 0) return stage1Order.slice(0, limit);
  const stage1RankById = new Map<string, number>();
  for (let index = 0; index < stage1Order.length; index++) {
    stage1RankById.set(stage1Order[index]!.practiceId, index);
  }
  const scored = rerankedOrder.map((candidate, rerankRank) => {
    const stage1Rank = stage1RankById.get(candidate.practiceId);
    const stage2Score = RERANK_STAGE2_WEIGHT / (RERANK_BLEND_K + rerankRank);
    const stage1Score =
      stage1Rank === undefined ? 0 : RERANK_STAGE1_WEIGHT / (RERANK_BLEND_K + stage1Rank);
    return {
      candidate,
      rerankRank,
      stage1Rank: stage1Rank ?? Number.POSITIVE_INFINITY,
      score: stage2Score + stage1Score,
    };
  });
  return scored
    .sort((left, right) => {
      if (left.score !== right.score) return right.score - left.score;
      if (left.rerankRank !== right.rerankRank) return left.rerankRank - right.rerankRank;
      if (left.stage1Rank !== right.stage1Rank) return left.stage1Rank - right.stage1Rank;
      return compareCodeUnits(left.candidate.practiceId, right.candidate.practiceId);
    })
    .slice(0, limit)
    .map((entry) => entry.candidate);
}

/**
 * Resolve reranker output strictly against the canonical Stage-1 pool:
 * - preserves Engine ownership of canonical snapshot objects (ignores foreign or duplicate IDs),
 * - falls back to Stage-1 ordering when the reranker returns an empty or partial list,
 * - preserves any Stage-1 tail beyond the reranker's bounded candidate width up to `limit`.
 */
export function resolveRerankedSelection(
  stage1: readonly QueryPractice[],
  reranked: readonly QueryCandidateIdentity[],
  limit: number,
): readonly QueryPractice[] {
  if (stage1.length === 0 || limit <= 0) return [];
  const canonicalById = new Map<string, QueryPractice>();
  for (const practice of stage1) {
    canonicalById.set(practice.practiceId, practice);
  }
  const selected: QueryPractice[] = [];
  const seen = new Set<string>();
  for (const item of reranked) {
    if (selected.length >= limit) break;
    if (seen.has(item.practiceId)) continue;
    const canonical = canonicalById.get(item.practiceId);
    if (canonical === undefined) continue;
    seen.add(item.practiceId);
    selected.push(canonical);
  }
  for (const practice of stage1) {
    if (selected.length >= limit) break;
    if (seen.has(practice.practiceId)) continue;
    seen.add(practice.practiceId);
    selected.push(practice);
  }
  return selected;
}
