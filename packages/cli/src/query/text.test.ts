import { expect, test } from "bun:test";

import { renderQueryDecisionText } from "./text.js";

const hit = {
  practiceId: "sample.react-auth",
  title: "Use the existing authentication service",
  stage: "implementation",
  techStack: ["react"],
  appliesWhen: "adding authentication to a React page",
  severity: "warn",
  contentDigest: "a".repeat(64),
};

test("summary query text keeps only triage fields without metadata repeated by JSON", () => {
  const semantic = renderQueryDecisionText({
    mode: "semantic",
    profileId: "p".repeat(64),
    coverage: "complete",
    ranking: "rrf60",
    results: [hit],
  });
  expect(semantic).toContain("practiceId: sample.react-auth");
  expect(semantic).toContain("appliesWhen: adding authentication");
  expect(semantic).not.toContain("title:");
  expect(semantic).not.toContain("stage:");
  expect(semantic).not.toContain("techStack:");
  expect(semantic).not.toContain("contentDigest:");
  expect(semantic).not.toContain("profileId:");
  expect(semantic).not.toContain("coverage:");
  expect(semantic).not.toContain("ranking:");
  expect(semantic).not.toContain("severity: warn");

  const keyword = renderQueryDecisionText({
    mode: "keyword",
    results: [{ ...hit, severity: "critical", techStack: [] }],
  });
  expect(keyword).toContain("mode: keyword");
  expect(keyword).toContain("practiceId: sample.react-auth");
  expect(keyword).toContain("appliesWhen: adding authentication");
  expect(keyword).toContain("severity: critical");
  expect(keyword).not.toContain("title:");
  expect(keyword).not.toContain("stage:");
  expect(keyword).not.toContain("techStack:");
});

test("id-only query text omits appliesWhen while preserving non-default severity and recovery metadata", () => {
  const ready = renderQueryDecisionText(
    {
      mode: "keyword",
      retrievalMethod: "single-vector",
      coverage: "partial",
      indexedPracticeCount: 2,
      totalPracticeCount: 5,
      results: [hit, { ...hit, practiceId: "sample.critical-auth", severity: "critical" }],
      context: {
        state: "degraded",
        warnings: [{ code: "practice.invalid", layerDepth: 1, practiceId: "sample.bad" }],
      },
    },
    "id-only",
  );
  expect(ready).toContain("mode: keyword");
  expect(ready).toContain("retrievalMethod: single-vector");
  expect(ready).toContain("coverage: partial");
  expect(ready).toContain("indexedPracticeCount: 2");
  expect(ready).toContain("totalPracticeCount: 5");
  expect(ready).toContain("practiceId: sample.react-auth");
  expect(ready).toContain("practiceId: sample.critical-auth");
  expect(ready).toContain("severity: critical");
  expect(ready).toContain("practiceId: sample.bad");
  expect(ready).not.toContain("appliesWhen:");
  expect(ready).not.toContain("title:");
  expect(ready).not.toContain("stage:");
  expect(ready).not.toContain("techStack:");
  expect(ready).not.toContain("severity: warn");

  const empty = renderQueryDecisionText(
    {
      mode: "semantic",
      results: [],
      empty: {
        reason: "empty",
        nextAction: "finish-lookup",
        message: "Query completed successfully but returned no Practices.",
      },
    },
    "id-only",
  );
  expect(empty).toContain("Query completed successfully but returned no Practices.");
  expect(empty).toContain("results: []");

  const preparing = renderQueryDecisionText(
    {
      state: "preparing",
      retrievalMethod: "single-vector",
      preparationId: "opaque-id",
      message: "Check lore model status, then retry.",
    },
    "id-only",
  );
  expect(preparing).toContain("state: preparing");
  expect(preparing).toContain("retrievalMethod: single-vector");
  expect(preparing).toContain("message: Check lore model status, then retry.");

  const indexing = renderQueryDecisionText(
    {
      state: "indexing",
      operationId: "opaque-id",
      indexedPracticeCount: 1,
      totalPracticeCount: 4,
      message: "Retry shortly.",
    },
    "id-only",
  );
  expect(indexing).toContain("state: indexing");
  expect(indexing).toContain("operationId: opaque-id");
  expect(indexing).toContain("indexedPracticeCount: 1");
  expect(indexing).toContain("totalPracticeCount: 4");
});

test("partial coverage and degraded context remain visible even with no hits", () => {
  const text = renderQueryDecisionText({
    mode: "semantic",
    profileId: "p".repeat(64),
    coverage: "partial",
    indexedPracticeCount: 2,
    totalPracticeCount: 3,
    operationId: "opaque-id",
    results: [],
    context: {
      state: "degraded",
      warnings: [{ code: "practice.invalid", layerDepth: 1, practiceId: "sample.bad" }],
    },
  });
  expect(text).toContain("coverage: partial");
  expect(text).toContain("indexedPracticeCount: 2");
  expect(text).toContain("totalPracticeCount: 3");
  expect(text).toContain("results: []");
  expect(text).toContain("practiceId: sample.bad");
  expect(text).not.toContain("operationId:");
});

test("preparing and indexing text cannot be mistaken for empty results", () => {
  const preparing = renderQueryDecisionText({
    state: "preparing",
    preparationId: "opaque-id",
    message: "Check lore model status, then retry.",
  });
  expect(preparing).toContain("state: preparing");
  expect(preparing).toContain("message: Check lore model status, then retry.");
  expect(preparing).not.toContain("preparationId:");
  expect(preparing).not.toContain("results:");

  const indexing = renderQueryDecisionText({
    state: "indexing",
    operationId: "opaque-id",
    indexedPracticeCount: 2,
    totalPracticeCount: 3,
    message: "Retry shortly.",
  });
  expect(indexing).toContain("state: indexing");
  expect(indexing).toContain("operationId: opaque-id");
  expect(indexing).toContain("indexedPracticeCount: 2");
  expect(indexing).not.toContain("results:");
});

test("query text names the retrieval method only when it is not the default", () => {
  const ready = { mode: "semantic", profileId: "p".repeat(64), coverage: "complete", results: [] };
  expect(renderQueryDecisionText({ ...ready, retrievalMethod: "multi-view-vector" })).not.toContain(
    "retrievalMethod:",
  );
  expect(renderQueryDecisionText({ ...ready, retrievalMethod: "single-vector" })).toContain(
    "retrievalMethod: single-vector",
  );
  const indexing = {
    state: "indexing",
    operationId: "opaque-id",
    indexedPracticeCount: 0,
    totalPracticeCount: 3,
    message: "Retry shortly.",
  };
  expect(
    renderQueryDecisionText({ ...indexing, retrievalMethod: "multi-view-vector" }),
  ).not.toContain("retrievalMethod:");
  expect(renderQueryDecisionText({ ...indexing, retrievalMethod: "single-vector" })).toContain(
    "retrievalMethod: single-vector",
  );
});
