import type { QueryCandidateIdentity } from "./result";

export const FUSION_BRANCH_LIMIT = 50;
/**
 * Relative BM25 confidence floor for keyword candidates entering RRF60.
 * Suppresses weak long-tail hits that only matched incidental terms.
 */
export const KEYWORD_FUSION_MIN_SCORE_RATIO = 0.35;

/** Filter weak tail keyword hits relative to the strongest BM25 hit before rank fusion. */
export function filterConfidentKeywordCandidates<T extends QueryCandidateIdentity>(
  keyword: readonly T[],
  keywordScores?: ReadonlyMap<string, number>,
  minScoreRatio = KEYWORD_FUSION_MIN_SCORE_RATIO,
): readonly T[] {
  if (keyword.length === 0 || keywordScores === undefined || minScoreRatio <= 0) {
    return keyword;
  }
  const topScore = keywordScores.get(keyword[0]!.practiceId);
  if (topScore === undefined || !Number.isFinite(topScore) || topScore <= 0) {
    return keyword;
  }
  const floor = topScore * minScoreRatio;
  return keyword.filter((candidate) => {
    const score = keywordScores.get(candidate.practiceId);
    return score === undefined || score >= floor;
  });
}

/** Each branch supplies unique IDs in rank order. Only ranks in its window contribute. */
export function fuseRrf60<T extends QueryCandidateIdentity>(
  vector: readonly T[],
  keyword: readonly T[],
  limit: number,
  keywordScores?: ReadonlyMap<string, number>,
): readonly T[] {
  const confidentKeyword = filterConfidentKeywordCandidates(
    keyword.slice(0, FUSION_BRANCH_LIMIT),
    keywordScores,
  );
  if (confidentKeyword.length === 0) return vector.slice(0, Math.min(limit, FUSION_BRANCH_LIMIT));
  const pool = new Map<string, { candidate: T; score: number; vectorRank: number }>();
  for (let i = 0; i < Math.min(vector.length, FUSION_BRANCH_LIMIT); i++) {
    const candidate = vector[i]!;
    pool.set(candidate.practiceId, { candidate, score: 1 / (61 + i), vectorRank: i + 1 });
  }
  for (let i = 0; i < confidentKeyword.length; i++) {
    const candidate = confidentKeyword[i]!;
    const score = 1 / (61 + i);
    const entry = pool.get(candidate.practiceId);
    if (entry === undefined) {
      pool.set(candidate.practiceId, { candidate, score, vectorRank: Infinity });
    } else {
      entry.score += score;
    }
  }
  return [...pool.values()]
    .sort((a, b) => {
      if (a.score !== b.score) return b.score - a.score;
      if (a.vectorRank !== b.vectorRank) return a.vectorRank - b.vectorRank;
      return a.candidate.practiceId < b.candidate.practiceId ? -1 : 1;
    })
    .slice(0, limit)
    .map((entry) => entry.candidate);
}
