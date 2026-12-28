import { expect, test } from "bun:test";
import type { DocumentVector, QueryVector } from "../../representation";
import { SemanticIndexQueryError } from "../../errors";
import { prepareMultiViewScorer } from "./scoring";

function document(inputKey: string, channel: string, values: readonly number[]): DocumentVector {
  return {
    inputKey,
    channel,
    ordinal: Number(inputKey.split(":")[1]),
    embedding: Float32Array.from(values),
  };
}
function query(values: readonly number[], weight = 1, inputKey = "clause:0000"): QueryVector {
  return { inputKey, embedding: Float32Array.from(values), weight };
}

test("task-card anchors scoring and caps uplift from an isolated high-scoring body chunk", () => {
  const queries = [query([1, 0])];
  // taskMax = 0.2, rawBody = 0.5*0.8 + 0.5*0.4 = 0.6 -> capped at 0.2 + 0.02 = 0.22
  // score = 0.65 * 0.2 + 0.35 * 0.22 = 0.207
  const weakCardStrongBody = [
    document("task-card:0000", "task-card", [0.2, 0.9797959]),
    document("body:0000", "body", [0.8, 0.6]),
    document("body:0001", "body", [0, 1]),
  ];
  const strongCardModerateBody = [
    document("task-card:0000", "task-card", [0.45, 0.8930286]),
    document("body:0000", "body", [0.35, 0.9367497]),
  ];
  const scorer = prepareMultiViewScorer(queries, 2);
  expect(scorer.score(weakCardStrongBody)).toBeCloseTo(0.207, 6);
  expect(scorer.score(strongCardModerateBody)).toBeCloseTo(0.415, 6);
  expect(scorer.score(strongCardModerateBody)).toBeGreaterThan(scorer.score(weakCardStrongBody));
});

test("additional identical body chunks cannot linearly raise a score", () => {
  const scorer = prepareMultiViewScorer([query([0.8, 0.6])], 2);
  expect(scorer.score([document("body:0000", "body", [1, 0])])).toBeCloseTo(0.8, 6);
  expect(
    scorer.score(
      [0, 1, 2].map((ordinal) =>
        document(`body:${String(ordinal).padStart(4, "0")}`, "body", [1, 0]),
      ),
    ),
  ).toBeCloseTo(0.8, 6);
});

test("a background-only clause cannot carry the Practice and clause weights control averaging", () => {
  const vectors = [document("body:0000", "body", [1, 0])];
  expect(
    prepareMultiViewScorer([query([1, 0]), query([0, 1], 1, "clause:0001")], 2).score(vectors),
  ).toBeCloseTo(0.5, 6);
  expect(
    prepareMultiViewScorer([query([1, 0], 3), query([0, 1], 1, "clause:0001")], 2).score(vectors),
  ).toBeCloseTo(0.75, 6);
  expect(
    prepareMultiViewScorer([query([1, 0]), query([0.6, 0.8], 1, "clause:0001")], 2).score(vectors),
  ).toBeCloseTo(0.8, 6);
});

test("scorers have no mutable cross-call or cross-query accumulators", () => {
  const first = prepareMultiViewScorer([query([1, 0])], 2);
  const second = prepareMultiViewScorer([query([0, 1])], 2);
  const vectors = [
    document("task-card:0000", "task-card", [0.6, 0.8]),
    document("body:0000", "body", [0.2, 0.9797959]),
    document("body:0001", "body", [0.1, 0.9949874]),
  ];
  const baseline = first.score(vectors);
  second.score(vectors);
  expect(first.score([...vectors].reverse())).toBeCloseTo(baseline, 12);
  expect(first.score(vectors)).toBeCloseTo(baseline, 12);
});

test("unsupported channels, a whole-document full input and malformed query vectors fail explicitly", () => {
  const scorer = prepareMultiViewScorer([query([1, 0])], 2);
  for (const vectors of [
    [document("full:0000", "full", [1, 0])],
    [document("unknown:0000", "unknown", [1, 0])],
    [],
  ]) {
    expect(() => scorer.score(vectors)).toThrow(SemanticIndexQueryError);
  }
  for (const queries of [
    [query([1, 0, 0])],
    [query([1, 0], 0)],
    [query([Number.NaN, 0])],
    [query([0, Number.NaN])],
    [query([Number.POSITIVE_INFINITY, 0])],
    [query([0, Number.NEGATIVE_INFINITY])],
    [query([1, 0]), query([0, 1])],
  ]) {
    expect(() => prepareMultiViewScorer(queries, 2)).toThrow(SemanticIndexQueryError);
  }
});
