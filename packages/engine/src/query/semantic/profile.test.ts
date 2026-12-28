import { expect, test } from "bun:test";

import { resolveVectorRetrievalMethod } from "./methods/catalog";
import type { VectorRetrievalMethod } from "./methods/types";
import { createVectorExecution } from "./profile";

const encoding = { encodingId: "a".repeat(64), dimensions: 384 };

test("equivalent executions share a profile while distinct document projections remain isolated", () => {
  const single = resolveVectorRetrievalMethod("single-vector");
  const multi = resolveVectorRetrievalMethod("multi-view-vector");
  const first = createVectorExecution(encoding, single);
  expect(first.method).toBe(single);
  expect(first.profile.profileId).toBe(createVectorExecution(encoding, single).profile.profileId);
  expect(first.profile.profileId).not.toBe(
    createVectorExecution(encoding, multi).profile.profileId,
  );
});

test("queryVersion and scoringVersion changes do not invalidate profileId", () => {
  const method = resolveVectorRetrievalMethod("multi-view-vector");
  const baseline = createVectorExecution(encoding, method);
  const changedQuery: VectorRetrievalMethod = {
    ...method,
    queryRecipe: { ...method.queryRecipe, queryVersion: method.queryRecipe.queryVersion + 1 },
  };
  const changedScoring: VectorRetrievalMethod = {
    ...method,
    queryRecipe: { ...method.queryRecipe, scoringVersion: method.queryRecipe.scoringVersion + 1 },
  };
  const queryExec = createVectorExecution(encoding, changedQuery);
  const scoringExec = createVectorExecution(encoding, changedScoring);
  expect(queryExec.profile.profileId).toBe(baseline.profile.profileId);
  expect(scoringExec.profile.profileId).toBe(baseline.profile.profileId);
  expect(queryExec.profile.queryProjectionVersion).toBe(
    baseline.profile.queryProjectionVersion + 1,
  );
  expect(scoringExec.profile.scoringVersion).toBe(baseline.profile.scoringVersion + 1);
});

test("methods sharing the same document projection share profileId", () => {
  const multi = resolveVectorRetrievalMethod("multi-view-vector");
  const variant: VectorRetrievalMethod = {
    ...multi,
    methodId: "single-vector",
    queryRecipe: { methodId: "single-vector", queryVersion: 99, scoringVersion: 42 },
  };
  expect(createVectorExecution(encoding, variant).profile.profileId).toBe(
    createVectorExecution(encoding, multi).profile.profileId,
  );
});

test("documentProjectionId, documentProjectionVersion, encodingId, and dimensions all bind profileId", () => {
  const method = resolveVectorRetrievalMethod("multi-view-vector");
  const id = createVectorExecution(encoding, method).profile.profileId;
  const bumpedDocVersion: VectorRetrievalMethod = {
    ...method,
    documentProjection: {
      ...method.documentProjection,
      recipe: {
        ...method.documentProjection.recipe,
        version: method.documentProjection.recipe.version + 1,
      },
    },
  };
  const switchedDocId: VectorRetrievalMethod = {
    ...method,
    documentProjection: {
      ...method.documentProjection,
      recipe: {
        ...method.documentProjection.recipe,
        projectionId: "single-vector",
      },
    },
  };
  expect(createVectorExecution(encoding, bumpedDocVersion).profile.profileId).not.toBe(id);
  expect(createVectorExecution(encoding, switchedDocId).profile.profileId).not.toBe(id);
  expect(createVectorExecution({ ...encoding, dimensions: 2 }, method).profile.profileId).not.toBe(
    id,
  );
  expect(
    createVectorExecution({ ...encoding, encodingId: "b".repeat(64) }, method).profile.profileId,
  ).not.toBe(id);
});
