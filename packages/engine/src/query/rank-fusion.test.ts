import { expect, test } from "bun:test";

import { fuseRrf60 } from "./rank-fusion";

function candidates(...ids: string[]) {
  return ids.map((practiceId) => ({ practiceId, contentDigest: practiceId }));
}

test("sums the two ranks once and breaks ties by the vector branch's rank", () => {
  const vector = candidates("z", "a", "vector-only", "fourth");
  const keyword = candidates("a", "z", "keyword-only");
  const expected = candidates("z", "a", "vector-only", "keyword-only", "fourth");
  expect(fuseRrf60(vector, keyword, 5)).toEqual(expected);
  expect(fuseRrf60(vector, keyword, 1)).toEqual(expected.slice(0, 1));
  expect(fuseRrf60(vector, [], 2)).toEqual(candidates("z", "a"));
});

test("rank 50 contributes even at K=1, while rank 51 contributes nothing", () => {
  const ids = Array.from({ length: 51 }, (_, i) => `v${i + 1}`);
  const vector = candidates(...ids);
  const keyword = candidates(
    "v50",
    "v51",
    ...Array.from({ length: 48 }, (_, i) => `k${i + 3}`),
    "v1",
  );
  const expected = candidates("v50", "v1", "v2", "v51", "v3");
  const fifty = fuseRrf60(vector, keyword, 50);
  expect(fifty.slice(0, 5)).toEqual(expected);
  expect(fuseRrf60(vector, keyword, 5)).toEqual(expected);
  expect(fuseRrf60(vector, keyword, 1)).toEqual(expected.slice(0, 1));
  expect(fuseRrf60(vector, [], 50)).toEqual(candidates(...ids.slice(0, 50)));
});
