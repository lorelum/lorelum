import type { QueryEmbeddingInput } from "../../representation";

/**
 * Query clauses are split only at semantic boundaries that survive across
 * languages. This is not a keyword extractor: the fragments are encoded with
 * the same embedding model as the complete query, and no fragment receives a
 * hand-authored role label or lexical weight.
 */
const QUERY_VIEW_BOUNDARY = /(?:[.!?;。！？；,，、:：]+|\r?\n)+/u;
const MAX_QUERY_VIEWS = 12;
const MIN_QUERY_VIEW_CODE_POINTS = 4;

function compact(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function codePoints(text: string): number {
  return Array.from(text).length;
}

function queryFragments(text: string): readonly string[] {
  const raw = text
    .split(QUERY_VIEW_BOUNDARY)
    .map(compact)
    .filter((part) => part.length > 0);
  if (raw.length === 0) return Object.freeze([compact(text)]);

  const merged: string[] = [];
  for (const part of raw) {
    const previous = merged.at(-1);
    if (
      previous !== undefined &&
      (codePoints(previous) < MIN_QUERY_VIEW_CODE_POINTS ||
        codePoints(part) < MIN_QUERY_VIEW_CODE_POINTS)
    ) {
      merged[merged.length - 1] = compact(`${previous} ${part}`);
      continue;
    }
    merged.push(part);
  }

  const maxClauses = merged.length > 1 ? MAX_QUERY_VIEWS - 1 : MAX_QUERY_VIEWS;
  while (merged.length > maxClauses) {
    const last = merged.pop();
    const previous = merged.pop();
    if (previous === undefined || last === undefined) break;
    merged.push(compact(`${previous} ${last}`));
  }
  return Object.freeze(merged);
}

/**
 * Retain the compacted whole-query view alongside independent clauses whenever
 * a query splits into multiple clauses, so subject-less symptom clauses stay
 * anchored to the full query context while clauses still preserve action recall.
 */
export function projectMultiViewQuery(text: string): readonly QueryEmbeddingInput[] {
  const fragments = queryFragments(text);
  const clauseViews = fragments.map((fragment, ordinal) =>
    Object.freeze({
      inputKey: `clause:${ordinal.toString().padStart(4, "0")}`,
      text: fragment,
      weight: 1,
    }),
  );
  if (fragments.length <= 1) {
    return Object.freeze(clauseViews);
  }
  return Object.freeze([
    Object.freeze({
      inputKey: "whole:0000",
      text: compact(text),
      weight: 0.5,
    }),
    ...clauseViews,
  ]);
}
