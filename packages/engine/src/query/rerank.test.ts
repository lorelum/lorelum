import { expect, test } from "bun:test";

import type { EffectivePractice } from "../local-store";
import { canonicalizePractice } from "../local-store/model";
import { InvalidQueryRequestError } from "./errors";
import {
  blendRerankWithStage1,
  DEFAULT_RERANK_CANDIDATE_WIDTH,
  formatRerankCard,
  resolveRerankCandidateWidth,
  resolveRerankedSelection,
} from "./rerank";
import type { QueryPractice } from "./result";

function effectiveFixture(
  id: string,
  packName: string,
  options: {
    readonly title?: string;
    readonly techStack?: readonly string[];
    readonly antiPatterns?: readonly { id: string; name: string; description: string }[];
  } = {},
): EffectivePractice {
  const canonical = canonicalizePractice({
    id,
    title: options.title ?? `Title for ${id}`,
    stage: "implementation",
    tech_stack: [...(options.techStack ?? ["backend"])],
    applies_when: "When bounding heavy work on async event loops.",
    body: "Long body prose that should stay out of compact rerank cards.",
    severity: "warn",
    ...(options.antiPatterns === undefined ? {} : { anti_patterns: [...options.antiPatterns] }),
  });
  return {
    practiceId: id,
    ...canonical,
    sources: [
      {
        packName,
        practiceId: id,
        contentDigest: canonical.contentDigest,
        sourcePath: `practices/${id}.md`,
        canonicalPractice: canonical,
      },
    ],
  };
}

test("formatRerankCard emits compact structured applicability metadata without body prose", () => {
  const effective = effectiveFixture("backend.concurrency.avoid-blocking", "backend-engineering", {
    title: "Keep Blocking Work Off Event Loops",
    techStack: ["backend", "nodejs"],
    antiPatterns: [
      {
        id: "sync-pdf-render",
        name: "Sync PDF rendering on request thread",
        description: "Blocks concurrent requests.",
      },
    ],
  });
  const card = formatRerankCard(effective);
  expect(card).toBe(
    [
      "Pack: backend-engineering | Stack: backend, nodejs | Stage: implementation",
      "Title: Keep Blocking Work Off Event Loops",
      "Applies when: When bounding heavy work on async event loops.",
      "Anti-patterns: Sync PDF rendering on request thread",
    ].join("\n"),
  );
  expect(card).not.toContain("Long body prose");
});

test("resolveRerankCandidateWidth defaults cleanly and rejects invalid widths", () => {
  expect(resolveRerankCandidateWidth()).toBe(DEFAULT_RERANK_CANDIDATE_WIDTH);
  expect(resolveRerankCandidateWidth(1)).toBe(1);
  expect(resolveRerankCandidateWidth(25)).toBe(25);
  for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    expect(() => resolveRerankCandidateWidth(invalid)).toThrow(InvalidQueryRequestError);
  }
});

test("resolveRerankedSelection enforces canonical Stage-1 snapshot ownership, deduplicates, and falls back on empty or partial reranks", () => {
  const first = effectiveFixture("pack.first", "pack-a", {
    title: "Canonical First",
  }) as QueryPractice;
  const second = effectiveFixture("pack.second", "pack-a", {
    title: "Canonical Second",
  }) as QueryPractice;
  const third = effectiveFixture("pack.third", "pack-a", {
    title: "Canonical Third",
  }) as QueryPractice;
  const stage1 = [first, second, third];

  // Empty rerank falls back cleanly to Stage-1.
  expect(resolveRerankedSelection(stage1, [], 2).map((p) => p.practiceId)).toEqual([
    "pack.first",
    "pack.second",
  ]);
  expect(resolveRerankedSelection(stage1, [{ practiceId: "pack.second" }], 0)).toEqual([]);

  // Ignores foreign IDs, deduplicates repeats, preserves canonical objects, and appends Stage-1 tail.
  const resolved = resolveRerankedSelection(
    [first, second],
    [
      { practiceId: "foreign.unvalidated", score: 0.99 },
      { practiceId: "pack.third", score: 0.95 }, // out-of-width tail ID must not be promoted
      { practiceId: "pack.second", score: 0.85 },
      { practiceId: "pack.second", score: 0.85 },
    ],
    3,
    [third],
  );
  expect(resolved.map((p) => p.practiceId)).toEqual(["pack.second", "pack.first", "pack.third"]);
  expect(resolved[0]).toBe(second);
  expect(resolved[0]!.practice.title).toBe("Canonical Second");
});

test("blendRerankWithStage1 combines Stage-2 scores with Stage-1 rank via deterministic 3:1 RRF", () => {
  const candidates = [
    { practiceId: "frontend.decoy", stage1Rank: 0, cardText: "card 0" },
    { practiceId: "backend.primary", stage1Rank: 3, cardText: "card 3" },
    { practiceId: "backend.secondary", stage1Rank: 1, cardText: "card 1" },
  ];
  const blended = blendRerankWithStage1(candidates, [-8.5, 2.4, 0.9]);
  expect(blended.map((item) => item.practiceId)).toEqual([
    "backend.primary",
    "backend.secondary",
    "frontend.decoy",
  ]);
  expect(blended[0]!.score).toBeCloseTo(3 / 60 + 1 / 63, 10);
  expect(blended[1]!.score).toBeCloseTo(3 / 61 + 1 / 61, 10);
  expect(blended[2]!.score).toBeCloseTo(3 / 62 + 1 / 60, 10);

  // Reject mismatched length or non-finite scores cleanly.
  expect(() => blendRerankWithStage1(candidates, [1, 2])).toThrow(InvalidQueryRequestError);
  expect(() => blendRerankWithStage1(candidates, [1, Number.NaN, 0])).toThrow(
    InvalidQueryRequestError,
  );
  expect(blendRerankWithStage1([], [])).toEqual([]);
});
