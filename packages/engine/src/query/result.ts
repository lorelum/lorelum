import type { EffectivePractice } from "../local-store";
import type { QueryHit } from "./types";

/** Candidate identity shared by keyword and semantic result assembly. */
export interface QueryCandidateIdentity {
  readonly practiceId: string;
  readonly contentDigest: string;
}

export type QueryPractice = EffectivePractice & {
  practice: EffectivePractice["practice"] & { severity: QueryHit["severity"] };
};

function isCanonical(effective: EffectivePractice): effective is QueryPractice {
  return effective.practice.severity !== undefined;
}

export function queryPracticesById(practices: readonly EffectivePractice[]) {
  return new Map(practices.map((practice) => [practice.practiceId, practice]));
}

/** Validate every scored identity, retaining only the rows needed for ranking or display. */
export function resolveQueryCandidates(
  byId: ReadonlyMap<string, EffectivePractice>,
  candidates: readonly QueryCandidateIdentity[],
  createError: (message: string) => Error,
  limit = candidates.length,
): readonly QueryPractice[] {
  const rows: QueryPractice[] = [];
  for (const candidate of candidates) {
    const effective = byId.get(candidate.practiceId);
    if (effective === undefined || effective.contentDigest !== candidate.contentDigest) {
      throw createError("Query candidate differs from its query snapshot");
    }
    if (!isCanonical(effective)) throw createError("Query snapshot is not canonical");
    if (rows.length < limit) rows.push(effective);
  }
  return rows;
}

export function summarizeQueryPractices(practices: readonly QueryPractice[]): readonly QueryHit[] {
  const results = practices.map((effective): QueryHit => {
    const { practice } = effective;
    return Object.freeze({
      practiceId: effective.practiceId,
      title: practice.title,
      stage: practice.stage,
      techStack: Object.freeze([...practice.tech_stack]),
      appliesWhen: practice.applies_when,
      severity: practice.severity,
      contentDigest: effective.contentDigest,
    });
  });
  return Object.freeze(results);
}

export function assembleQueryHits(
  practices: readonly EffectivePractice[],
  candidates: readonly QueryCandidateIdentity[],
  createError: (message: string) => Error,
): readonly QueryHit[] {
  return summarizeQueryPractices(
    resolveQueryCandidates(queryPracticesById(practices), candidates, createError),
  );
}
