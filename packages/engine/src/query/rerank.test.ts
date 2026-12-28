import { expect, test } from "bun:test";

import type { EffectivePractice } from "../local-store";
import { canonicalizePractice } from "../local-store/model";
import { blendRerankWithStage1, formatRerankCard, resolveRerankedSelection } from "./rerank";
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

test("blendRerankWithStage1 favors Stage-2 order while preserving Stage-1 recall signal deterministically", () => {
  const make = (...ids: string[]) =>
    ids.map((practiceId) => ({ practiceId, contentDigest: practiceId }));
  const stage1 = make("noise", "target-a", "target-b", "other");
  const reranked = make("target-b", "target-a", "other", "noise");

  // target-b: 3/10 + 1/12 = 0.3833 (#1)
  // target-a: 3/11 + 1/11 = 0.3636 (#2)
  // noise:    3/13 + 1/10 = 0.3308 (#3, Stage-1 #1 breaks above Stage-2 #3/Stage-1 #4 other=0.3269)
  expect(blendRerankWithStage1(stage1, reranked, 3).map((item) => item.practiceId)).toEqual([
    "target-b",
    "target-a",
    "noise",
  ]);
  expect(blendRerankWithStage1(stage1, [], 2).map((item) => item.practiceId)).toEqual([
    "noise",
    "target-a",
  ]);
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

  // Ignores foreign IDs, deduplicates repeats, re-resolves canonical objects, and appends Stage-1 tail.
  const tamperedSecond = { ...second, practice: { ...second.practice, title: "Stale Tampered" } };
  const resolved = resolveRerankedSelection(
    stage1,
    [{ practiceId: "foreign.unvalidated", contentDigest: "bad" }, tamperedSecond, tamperedSecond],
    3,
  );
  expect(resolved.map((p) => p.practiceId)).toEqual(["pack.second", "pack.first", "pack.third"]);
  expect(resolved[0]!.practice.title).toBe("Canonical Second");
});
