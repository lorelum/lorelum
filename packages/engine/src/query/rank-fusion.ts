import type { QueryCandidateIdentity } from "./result";

export const FUSION_BRANCH_LIMIT = 50;

/** Each branch supplies unique IDs in rank order. Only ranks in its window contribute. */
export function fuseRrf60<T extends QueryCandidateIdentity>(
  vector: readonly T[],
  keyword: readonly T[],
  limit: number,
): readonly T[] {
  if (keyword.length === 0) return vector.slice(0, Math.min(limit, FUSION_BRANCH_LIMIT));
  const pool = new Map<string, { candidate: T; score: number; vectorRank: number }>();
  for (let i = 0; i < Math.min(vector.length, FUSION_BRANCH_LIMIT); i++) {
    const candidate = vector[i]!;
    pool.set(candidate.practiceId, { candidate, score: 1 / (61 + i), vectorRank: i + 1 });
  }
  for (let i = 0; i < Math.min(keyword.length, FUSION_BRANCH_LIMIT); i++) {
    const candidate = keyword[i]!;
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
