import type { EffectivePractice } from "../local-store";
import { InvalidQueryRequestError } from "./errors";
import type { QueryPractice } from "./result";

/** Default Stage-1 candidate pool width passed to a Stage-2 reranker when attached. */
export const DEFAULT_RERANK_CANDIDATE_WIDTH = 15;

/**
 * Immutable candidate DTO passed across the Stage-2 reranking boundary.
 * Exposes only identity, Stage-1 rank, and formatted card text so canonical
 * Practice snapshot objects remain exclusively owned by Engine.
 */
export interface RerankCandidate {
  readonly practiceId: string;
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

/** Ordered Stage-2 rerank output item. Engine re-resolves canonical Practice payloads by ID. */
export interface RerankResultItem {
  readonly practiceId: string;
  readonly score?: number;
}

/**
 * Optional Stage-2 reranking seam owned by Engine.
 *
 * Ownership and degradation contract:
 * - Implementations receive bounded candidate DTOs and return ordered `practiceId`
 *   entries (optionally carrying model scores) drawn from that bounded pool.
 * - For recoverable degradation (e.g. model unavailable or timeout), implementations return `[]`
 *   so Engine falls back losslessly to Stage-1 ordering.
 * - Exceptions thrown by `rerank()` propagate as query failures and are not silently swallowed.
 */
export interface QueryRerankerPort {
  rerank(request: RerankRequest): Promise<readonly RerankResultItem[]>;
}

export interface RerankOptions {
  readonly reranker: QueryRerankerPort;
  readonly candidateWidth?: number;
}

/** Validate optional rerank candidate width at the Engine query boundary. */
export function resolveRerankCandidateWidth(candidateWidth?: number): number {
  const width = candidateWidth ?? DEFAULT_RERANK_CANDIDATE_WIDTH;
  if (!Number.isSafeInteger(width) || width < 1) {
    throw new InvalidQueryRequestError("Rerank candidate width must be a positive safe integer");
  }
  return width;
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
 * Resolve reranker output strictly against the bounded Stage-1 prefix (`boundedPool`):
 * - preserves Engine ownership of canonical snapshot objects (ignores foreign, out-of-width,
 *   or duplicate IDs),
 * - falls back to Stage-1 prefix ordering when the reranker returns an empty or partial list,
 * - appends any untouched `stage1Tail` beyond the reranker's bounded candidate width up to `limit`.
 */
export function resolveRerankedSelection(
  boundedPool: readonly QueryPractice[],
  reranked: readonly RerankResultItem[],
  limit: number,
  stage1Tail: readonly QueryPractice[] = [],
): readonly QueryPractice[] {
  if ((boundedPool.length === 0 && stage1Tail.length === 0) || limit <= 0) return [];
  const canonicalById = new Map<string, QueryPractice>();
  for (const practice of boundedPool) {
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
  for (const practice of boundedPool) {
    if (selected.length >= limit) break;
    if (seen.has(practice.practiceId)) continue;
    seen.add(practice.practiceId);
    selected.push(practice);
  }
  for (const practice of stage1Tail) {
    if (selected.length >= limit) break;
    if (seen.has(practice.practiceId)) continue;
    seen.add(practice.practiceId);
    selected.push(practice);
  }
  return selected;
}
