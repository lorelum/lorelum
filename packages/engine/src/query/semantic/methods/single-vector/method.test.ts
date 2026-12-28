import { expect, test } from "bun:test";

import { SemanticIndexQueryError } from "../../errors";
import { singleVectorMethod } from "./method";

test("punctuation-bearing query remains one complete input with unit weight", () => {
  const text = "Review the request; keep context，保留全部前提。";
  expect(singleVectorMethod.projectQuery(text)).toEqual([
    { inputKey: "full:0000", text, weight: 1 },
  ]);
});

test("normalized full-vector cosine alone determines scores and invalid representations fail", () => {
  const scorer = singleVectorMethod.prepareScorer(
    [{ inputKey: "full:0000", embedding: new Float32Array([1, 0]), weight: 1 }],
    2,
  );
  const input = { inputKey: "full:0000", channel: "full", ordinal: 0 };
  expect(scorer.score([{ ...input, embedding: new Float32Array([0.8, 0.6]) }])).toBeCloseTo(0.8, 6);
  expect(scorer.score([{ ...input, embedding: new Float32Array([0, 1]) }])).toBe(0);
  expect(() =>
    scorer.score([{ ...input, channel: "body", embedding: new Float32Array([1, 0]) }]),
  ).toThrow(SemanticIndexQueryError);
});
