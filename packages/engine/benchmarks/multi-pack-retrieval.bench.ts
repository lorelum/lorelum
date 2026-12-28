/**
 * Multi-Pack Stage-1 retrieval diagnostic benchmark.
 *
 * Modes:
 *  1. Default (no env vars): self-contained synthetic multi-Pack fixture verifying
 *     body-uplift gating, stopword filtering, applicability column weights, and RRF confidence gating.
 *  2. External Store (`LORELUM_BENCH_STORE_ROOT=/path/to/store`): runs the 32-case multi-domain
 *     evaluation suite against an installed multi-Pack Store (offline keyword by default; set
 *     `LORELUM_BENCH_EMBED_URL` to an OpenAI-compatible `/v1/embeddings` endpoint +
 *     `LORELUM_BENCH_ENCODING_ID` / `LORELUM_BENCH_DIMENSIONS` to evaluate full semantic + RRF60).
 *
 * Never reads the developer's default Store unless `LORELUM_BENCH_STORE_ROOT` is explicitly set.
 */
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { createLocalStore, type EffectivePractice } from "../src/local-store";
import { canonicalizePractice } from "../src/local-store/model";
import {
  ContentAddressedSemanticProgressService,
  createContentAddressedSemanticServices,
  createVectorExecution,
  indexCorpusDigest,
  queryContentAddressedKeyword,
  resolveVectorRetrievalMethod,
  type EmbeddingPort,
} from "../src/query";
import { buildKeywordIndex } from "../src/query/keyword/keyword-index";
import { projectKeywordPractice } from "../src/query/keyword/projection";
import { fuseRrf60 } from "../src/query/rank-fusion";
import { prepareMultiViewScorer } from "../src/query/semantic/methods/multi-view/scoring";

export interface MultiPackEvalCase {
  readonly id: string;
  readonly category:
    | "repro"
    | "symptom"
    | "decoy"
    | "frontend"
    | "react"
    | "pack-creator"
    | "general"
    | "mixed";
  readonly text: string;
  readonly targets: readonly string[];
  readonly forbiddenPacks?: readonly string[];
}

export const MULTI_PACK_EVAL_CASES: readonly MultiPackEvalCase[] = [
  {
    id: "Q01_Repro1_PDFEventLoop",
    category: "repro",
    text: "Node realtime server PDF rendering blocks event loop, hangs and retains image memory. How to bound admission and terminate isolated work on deadline or disconnect?",
    targets: [
      "backend-engineering.concurrency.avoid-blocking-async-event-loops-and-thread-pools",
      "backend-engineering.resilience.protect-ingress-with-limits-and-backpressure",
      "backend-engineering.concurrency.own-task-lifetimes",
    ],
    forbiddenPacks: [
      "modern-web-guidance",
      "frontend-engineering",
      "react-web-craft",
      "pack-creator",
    ],
  },
  {
    id: "Q02_Repro2_PathTraversal",
    category: "repro",
    text: "Local asset imports join CSV paths to trusted directory; prevent traversal and symlink escapes while preserving missing file errors",
    targets: [
      "backend-engineering.storage.contain-untrusted-paths-and-archives",
      "backend-engineering.data.process-bulk-imports-exports-and-streams",
    ],
    forbiddenPacks: [
      "modern-web-guidance",
      "frontend-engineering",
      "react-web-craft",
      "pack-creator",
    ],
  },
  {
    id: "Q03_Repro3a_ConcurrentCSV",
    category: "repro",
    text: "Concurrent CSV imports on singleton services overwrite active channel and entity caches; isolate request state across async writes",
    targets: [
      "backend-engineering.concurrency.isolate-shared-memory-and-request-state",
      "backend-engineering.concurrency.guard-current-generation-writes",
    ],
    forbiddenPacks: [
      "modern-web-guidance",
      "frontend-engineering",
      "react-web-craft",
      "pack-creator",
    ],
  },
  {
    id: "Q04_Repro3b_BookingCancel",
    category: "repro",
    text: "Concurrent cancellation updates booking and recurring rows then calls external refunds and calendar deletion. How to atomically claim changed rows and handle ambiguous provider failures without changing API?",
    targets: [
      "backend-engineering.distributed.coordinate-workflows-and-compensating-actions",
      "backend-engineering.concurrency.guard-current-generation-writes",
      "backend-engineering.data.align-transactions-and-write-semantics",
      "backend-engineering.distributed.reconcile-desired-versus-observed-state",
    ],
    forbiddenPacks: [
      "modern-web-guidance",
      "frontend-engineering",
      "react-web-craft",
      "pack-creator",
    ],
  },
  {
    id: "Q05_Sym_ZH_ExportOOM",
    category: "symptom",
    text: "导出任务在客户断开连接后依然持续占用 CPU 和内存，导致其他请求全部排队超时，应该如何限制准入并及时终止任务？",
    targets: [
      "backend-engineering.concurrency.avoid-blocking-async-event-loops-and-thread-pools",
      "backend-engineering.resilience.protect-ingress-with-limits-and-backpressure",
      "backend-engineering.concurrency.own-task-lifetimes",
    ],
    forbiddenPacks: [
      "modern-web-guidance",
      "frontend-engineering",
      "react-web-craft",
      "pack-creator",
    ],
  },
  {
    id: "Q06_Sym_RetryStorm",
    category: "symptom",
    text: "Downstream payment call times out intermittently and every caller retries immediately, exhausting connection pools and cascading failures",
    targets: [
      "backend-engineering.resilience.bound-outbound-calls-and-retries",
      "backend-engineering.resilience.prevent-retry-storms-and-cache-stampedes",
    ],
    forbiddenPacks: [
      "modern-web-guidance",
      "frontend-engineering",
      "react-web-craft",
      "pack-creator",
    ],
  },
  {
    id: "Q07_Sym_ZH_SQLiteLock",
    category: "symptom",
    text: "本地嵌入式数据库高并发读写时频繁报 database is locked，备份文件偶尔损坏，应该如何配置并发访问和安全备份？",
    targets: ["backend-engineering.storage.design-sqlite-and-local-database-concurrency"],
    forbiddenPacks: [
      "modern-web-guidance",
      "frontend-engineering",
      "react-web-craft",
      "pack-creator",
    ],
  },
  {
    id: "Q08_Sym_SubprocessHang",
    category: "symptom",
    text: "Spawning an external image converter process hangs forever when stderr buffer fills up and leaves orphan child processes on timeout",
    targets: [
      "backend-engineering.concurrency.bound-subprocess-execution-and-io",
      "backend-engineering.security.isolate-untrusted-workloads-and-execution-authority",
    ],
    forbiddenPacks: [
      "modern-web-guidance",
      "frontend-engineering",
      "react-web-craft",
      "pack-creator",
    ],
  },
  {
    id: "Q09_Sym_MultiTenantPool",
    category: "symptom",
    text: "Pooled Postgres connection occasionally leaks row-level security session variable from customer A into customer B query",
    targets: [
      "backend-engineering.security.isolate-multi-tenant-shared-resources",
      "backend-engineering.data.enforce-db-timeouts-and-pooler-limits",
    ],
    forbiddenPacks: [
      "modern-web-guidance",
      "frontend-engineering",
      "react-web-craft",
      "pack-creator",
    ],
  },
  {
    id: "Q10_Decoy_PR_ReactBug",
    category: "decoy",
    text: "I am opening a PR that fixes a React cache bug; a reviewer will see it without our chat history",
    targets: ["issue-pr-etiquette.pull-request.write-the-pr-body-for-a-cold-reviewer"],
    forbiddenPacks: ["pack-creator"],
  },
  {
    id: "Q11_Decoy_Review_BackendAuth",
    category: "decoy",
    text: "Reviewing a pull request that changes backend authentication middleware and database tenant filters; how should I structure the code review?",
    targets: [
      "code-review.navigation.start-review",
      "code-review.navigation.backend",
      "code-review.security.check-auth-and-tenant-boundaries",
    ],
    forbiddenPacks: ["pack-creator", "modern-web-guidance", "react-web-craft"],
  },
  {
    id: "Q12_Decoy_Spec_NodeCLI",
    category: "decoy",
    text: "Before changing how our Node.js CLI handles failed config writes and defaults, how should I write the product plan and normative specs?",
    targets: [
      "product-first-spec.planning.decide-spec-and-product-plan-gate",
      "product-first-spec.product.define-realistic-failures-and-recovery",
      "product-first-spec.product.state-defaults-consent-ownership-and-invariants",
    ],
    forbiddenPacks: ["pack-creator", "react-web-craft", "modern-web-guidance"],
  },
  {
    id: "Q13_Decoy_Backend_TimezoneCron",
    category: "decoy",
    text: "Scheduled billing job fires twice during daylight saving transition because server timestamps mix UTC and customer local IANA timezone windows",
    targets: ["backend-engineering.distributed.handle-clocks-timezones-and-scheduling"],
    forbiddenPacks: ["modern-web-guidance", "react-web-craft", "pack-creator"],
  },
  {
    id: "Q14_Decoy_Backend_AtomicFile",
    category: "decoy",
    text: "Writing local JSON state files directly leaves half-written config after a crash; how to persist local files atomically with fsync and rename?",
    targets: ["backend-engineering.storage.write-files-atomically-and-durably"],
    forbiddenPacks: ["pack-creator", "modern-web-guidance", "react-web-craft"],
  },
  {
    id: "Q15_FE_LongTask",
    category: "frontend",
    text: "Browser table export freezes the page UI for 3 seconds and drops user clicks while processing large rows",
    targets: [
      "frontend-engineering.performance.bound-interaction-work",
      "modern-web-guidance.platform.yield-long-tasks",
    ],
    forbiddenPacks: ["backend-engineering", "pack-creator"],
  },
  {
    id: "Q16_FE_FormA11y",
    category: "frontend",
    text: "How should form validation errors be announced to screen readers and focus managed on invalid submit?",
    targets: ["modern-web-guidance.ui.accessible-form-validation"],
    forbiddenPacks: ["backend-engineering", "pack-creator"],
  },
  {
    id: "Q17_FE_StaleAsyncRace",
    category: "frontend",
    text: "Fast search typing triggers out-of-order fetch responses where an older UI request overwrites the newer query results",
    targets: ["frontend-engineering.async.preserve-result-ownership"],
    forbiddenPacks: ["pack-creator"],
  },
  {
    id: "Q18_Web_SanitizeHTML",
    category: "frontend",
    text: "Rendering user-supplied rich HTML snippets in the browser without XSS vulnerabilities at the DOM insertion boundary",
    targets: ["modern-web-guidance.platform.sanitize-untrusted-html"],
    forbiddenPacks: ["pack-creator"],
  },
  {
    id: "Q19_Web_ZH_CalendarDate",
    category: "frontend",
    text: "浏览器端日期选择器只表示生日和日历日期，如何避免跨时区转换导致日期偏移一天？",
    targets: ["modern-web-guidance.platform.model-calendar-values"],
    forbiddenPacks: ["pack-creator"],
  },
  {
    id: "Q20_React_ServerState",
    category: "react",
    text: "Next.js App Router server helper caches user session in module scope",
    targets: ["react.server.no-module-request-state", "react.server.request-dedup-cache"],
    forbiddenPacks: ["pack-creator"],
  },
  {
    id: "Q21_React_DeriveState",
    category: "react",
    text: "React component copies props into useState and syncs them with useEffect causing stale renders",
    targets: ["react.rendering.derive-dont-mirror"],
    forbiddenPacks: ["backend-engineering", "pack-creator"],
  },
  {
    id: "Q22_React_SuspenseScope",
    category: "react",
    text: "A slow secondary widget blocks the entire Next.js page from streaming because there is no granular Suspense boundary",
    targets: ["react.async.suspense-boundary-scope"],
    forbiddenPacks: ["backend-engineering", "pack-creator"],
  },
  {
    id: "Q23_React_ZH_PropFlags",
    category: "react",
    text: "React 组件堆了五六个互斥的布尔 prop 导致状态组合爆炸，如何用显式变体或联合类型重构？",
    targets: [
      "react.composition.explicit-variants-over-flags",
      "react.composition.model-mutually-exclusive-props",
    ],
    forbiddenPacks: ["backend-engineering", "pack-creator"],
  },
  {
    id: "Q24_PackCreator_EN",
    category: "pack-creator",
    text: "Authoring a Lorelum Knowledge Pack: when should I put a file in references, assets, or scripts and link it from a practice?",
    targets: [
      "pack-creator.authoring.choose-reference-asset-or-script",
      "pack-creator.authoring.link-pack-resources-from-the-practice",
    ],
    forbiddenPacks: ["backend-engineering", "modern-web-guidance", "react-web-craft"],
  },
  {
    id: "Q25_PackCreator_ZH",
    category: "pack-creator",
    text: "制作 Lorelum 知识包时如何组织 references、assets 与 scripts 并在实践正文里引用",
    targets: [
      "pack-creator.authoring.choose-reference-asset-or-script",
      "pack-creator.authoring.link-pack-resources-from-the-practice",
    ],
    forbiddenPacks: ["backend-engineering", "modern-web-guidance", "react-web-craft"],
  },
  {
    id: "Q26_PackCreator_LocalOverlay",
    category: "pack-creator",
    text: "How do I create a repository-local Lorelum Pack under .lorelum/packs that overrides a global Practice cleanly?",
    targets: [
      "pack-creator.authoring.create-a-project-local-pack",
      "pack-creator.design.compose-inherited-project-layers",
    ],
    forbiddenPacks: ["backend-engineering", "modern-web-guidance", "react-web-craft"],
  },
  {
    id: "Q27_CodeReview_LargePR",
    category: "general",
    text: "How should I start reviewing a large mixed pull request diff safely?",
    targets: ["code-review.navigation.start-review", "code-review.navigation.large-or-mixed-pr"],
    forbiddenPacks: ["pack-creator"],
  },
  {
    id: "Q28_AntiSlop_FlagSoup",
    category: "general",
    text: "Adding a third boolean mode flag to a shared function whose branches keep diverging for legacy callers",
    targets: [
      "anti-slop.evolution.split-diverging-flows-instead-of-flag-soup",
      "anti-slop.legacy.isolate-new-behavior-with-a-seam",
    ],
    forbiddenPacks: ["pack-creator"],
  },
  {
    id: "Q29_PlainLang_Decision",
    category: "general",
    text: "How should I summarize an engineering investigation so a decision-maker knows what changed and what to decide without jargon?",
    targets: [
      "plain-language.delivery.summarize-for-the-readers-decision",
      "plain-language.delivery.explain-engineering-work-plainly",
      "agentic-coding.delivery.lead-with-engineering-conclusion",
    ],
    forbiddenPacks: ["pack-creator"],
  },
  {
    id: "Q30_Agentic_SessionHandoff",
    category: "general",
    text: "This long debugging conversation has accumulated stale plans and unrelated logs; when should I recommend starting a fresh session and write a checkpoint?",
    targets: [
      "agentic-coding.context.recommend-session-handoff",
      "agentic-coding.context.write-decision-dense-checkpoint",
    ],
    forbiddenPacks: ["pack-creator"],
  },
  {
    id: "Q31_Mixed_CheckoutFlow",
    category: "mixed",
    text: "Checkout page submits order to payment API with optimistic spinner; keep stale async UI response from overwriting newer state and keep server retries idempotent",
    targets: [
      "frontend-engineering.async.preserve-result-ownership",
      "backend-engineering.ingress.design-idempotent-mutations",
      "backend-engineering.resilience.bound-outbound-calls-and-retries",
    ],
  },
  {
    id: "Q32_Mixed_CORSCredentials",
    category: "mixed",
    text: "Browser SPA sends credentialed cross-origin fetch requests to backend API; how to configure CORS origin allowlists and cookies safely?",
    targets: [
      "backend-engineering.security.configure-cors-and-cross-origin-credentials",
      "backend-engineering.security.design-session-and-auth-lifecycles",
    ],
  },
];

export interface MultiPackMetrics {
  readonly label: string;
  readonly recallAt5: number;
  readonly recallAt15: number;
  readonly recallAt20: number;
  readonly mrr: number;
  readonly reproRecallAt5: number;
  readonly reproContamAt5: number;
  readonly symptomRecallAt5: number;
  readonly decoyTop1Hits: number;
  readonly decoyTotal: number;
}

export function evaluateRankings(
  label: string,
  cases: readonly MultiPackEvalCase[],
  rankedByCase: readonly (readonly string[])[],
  packOf: ReadonlyMap<string, string>,
): MultiPackMetrics {
  let r5 = 0;
  let r15 = 0;
  let r20 = 0;
  let mrr = 0;
  let reproR5 = 0;
  let reproN = 0;
  let reproContam = 0;
  let reproSlots = 0;
  let symR5 = 0;
  let symN = 0;
  let decoyTop1 = 0;
  let decoyN = 0;

  for (let i = 0; i < cases.length; i++) {
    const item = cases[i]!;
    const ranked = rankedByCase[i]!;
    const hit5 =
      item.targets.filter((t) => ranked.slice(0, 5).includes(t)).length / item.targets.length;
    const hit15 =
      item.targets.filter((t) => ranked.slice(0, 15).includes(t)).length / item.targets.length;
    const hit20 =
      item.targets.filter((t) => ranked.slice(0, 20).includes(t)).length / item.targets.length;
    let first = Number.POSITIVE_INFINITY;
    for (const target of item.targets) {
      const idx = ranked.indexOf(target);
      if (idx !== -1 && idx + 1 < first) first = idx + 1;
    }
    r5 += hit5;
    r15 += hit15;
    r20 += hit20;
    mrr += Number.isFinite(first) ? 1 / first : 0;

    if (item.category === "repro") {
      reproN += 1;
      reproR5 += hit5;
      for (const pid of ranked.slice(0, 5)) {
        reproSlots += 1;
        if (item.forbiddenPacks?.includes(packOf.get(pid) ?? "")) reproContam += 1;
      }
    } else if (item.category === "symptom") {
      symN += 1;
      symR5 += hit5;
    } else if (item.category === "decoy") {
      decoyN += 1;
      if (ranked[0] !== undefined && item.targets.includes(ranked[0])) decoyTop1 += 1;
    }
  }

  return {
    label,
    recallAt5: r5 / cases.length,
    recallAt15: r15 / cases.length,
    recallAt20: r20 / cases.length,
    mrr: mrr / cases.length,
    reproRecallAt5: reproN === 0 ? 0 : reproR5 / reproN,
    reproContamAt5: reproSlots === 0 ? 0 : reproContam / reproSlots,
    symptomRecallAt5: symN === 0 ? 0 : symR5 / symN,
    decoyTop1Hits: decoyTop1,
    decoyTotal: decoyN,
  };
}

function makeSyntheticPractice(
  packName: string,
  id: string,
  title: string,
  appliesWhen: string,
  techStack: readonly string[],
  body: string,
): EffectivePractice {
  const canonical = canonicalizePractice({
    id,
    title,
    stage: "implementation",
    tech_stack: [...techStack],
    applies_when: appliesWhen,
    body,
    severity: "warn",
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

function runSyntheticDiagnostics(): void {
  const practices = [
    makeSyntheticPractice(
      "backend-engineering",
      "backend.storage.contain-paths",
      "Contain Untrusted Paths and Symlinks",
      "When joining user-supplied CSV paths to a trusted local directory",
      ["backend"],
      "Resolve realpath and verify root prefix before reading files.",
    ),
    makeSyntheticPractice(
      "pack-creator",
      "pack-creator.authoring.choose-asset",
      "Choose a Pack Resource Kind",
      "When authoring references, assets, or scripts in a Knowledge Pack",
      ["lorelum-pack-authoring"],
      "Local asset imports and directory paths can be placed under assets/ while preserving file links in the pack directory.",
    ),
    makeSyntheticPractice(
      "issue-pr-etiquette",
      "pr.write-cold-body",
      "Write the PR Body for a Cold Reviewer",
      "When opening a pull request whose reviewer lacks chat history",
      ["github-contribution"],
      "Summarize the problem, decision, and verification cleanly.",
    ),
    makeSyntheticPractice(
      "react-web-craft",
      "react.server.cache",
      "Deduplicate Per-Request React Cache",
      "When caching duplicate data fetches inside a React Server Component render",
      ["react", "next"],
      "Wrap shared loaders in React.cache instead of module globals.",
    ),
  ];

  const kw = buildKeywordIndex(practices.map(projectKeywordPractice));
  try {
    const pathHits = kw.search(
      "how to join local CSV paths to a trusted directory and prevent symlink escapes",
      5,
    );
    const prHits = kw.search(
      "I am opening a PR that fixes a React cache bug; a reviewer will see it without our chat history",
      5,
    );
    const scorer = prepareMultiViewScorer(
      [{ inputKey: "whole:0000", embedding: Float32Array.from([1, 0]), weight: 1 }],
      2,
    );
    const strongCardScore = scorer.score([
      {
        inputKey: "task-card:0000",
        channel: "task-card",
        ordinal: 0,
        embedding: Float32Array.from([0.82, 0.5723635]),
      },
      {
        inputKey: "body:0000",
        channel: "body",
        ordinal: 0,
        embedding: Float32Array.from([0.8, 0.6]),
      },
    ]);
    const weakCardHotBodyScore = scorer.score([
      {
        inputKey: "task-card:0000",
        channel: "task-card",
        ordinal: 0,
        embedding: Float32Array.from([0.75, 0.6614378]),
      },
      {
        inputKey: "body:0000",
        channel: "body",
        ordinal: 0,
        embedding: Float32Array.from([0.92, 0.3919184]),
      },
    ]);
    const kwScores = new Map([
      ["backend.storage.contain-paths", 30],
      ["pack-creator.authoring.choose-asset", 5],
    ]);
    const vectorPool = [
      { practiceId: "pr.write-cold-body", contentDigest: "v1" },
      { practiceId: "pack-creator.authoring.choose-asset", contentDigest: "v2" },
      { practiceId: "backend.storage.contain-paths", contentDigest: "v3" },
    ];
    const keywordPool = [
      { practiceId: "backend.storage.contain-paths", contentDigest: "v3" },
      { practiceId: "react.server.cache", contentDigest: "v4" },
      { practiceId: "pack-creator.authoring.choose-asset", contentDigest: "v2" },
    ];
    const fusedUngated = fuseRrf60(vectorPool, keywordPool, 3);
    const fusedGated = fuseRrf60(vectorPool, keywordPool, 3, kwScores);

    const checks = {
      keywordPathTop1: pathHits[0]?.practiceId,
      keywordPrDecoyTop1: prHits[0]?.practiceId,
      taskCardGatingPasses: strongCardScore > weakCardHotBodyScore,
      strongCardScore: Number(strongCardScore.toFixed(4)),
      weakCardHotBodyScore: Number(weakCardHotBodyScore.toFixed(4)),
      confidenceGateDemotesWeakTail:
        fusedUngated[1]?.practiceId === "pack-creator.authoring.choose-asset" &&
        fusedGated[1]?.practiceId === "pr.write-cold-body",
    };

    console.log(JSON.stringify({ mode: "synthetic", checks }, null, 2));

    const failures: string[] = [];
    if (checks.keywordPathTop1 !== "backend.storage.contain-paths") {
      failures.push(`keywordPathTop1=${String(checks.keywordPathTop1)}`);
    }
    if (checks.keywordPrDecoyTop1 !== "pr.write-cold-body") {
      failures.push(`keywordPrDecoyTop1=${String(checks.keywordPrDecoyTop1)}`);
    }
    if (!checks.taskCardGatingPasses) {
      failures.push(
        `taskCardGatingPasses=false (${checks.strongCardScore} <= ${checks.weakCardHotBodyScore})`,
      );
    }
    if (!checks.confidenceGateDemotesWeakTail) {
      failures.push("confidenceGateDemotesWeakTail=false");
    }
    if (failures.length > 0) {
      throw new Error(`Synthetic multi-Pack retrieval invariants failed: ${failures.join(", ")}`);
    }
  } finally {
    kw.close();
  }
}

async function runExternalStoreBenchmark(storePath: string): Promise<void> {
  const store = createLocalStore();
  const root = { rootPath: resolve(storePath) };
  const snapshot = await store.readEffectivePracticeSnapshot(root);
  const byId = new Map(snapshot.practices.map((ep) => [ep.practiceId, ep]));
  const packOf = new Map(
    snapshot.practices.map((ep) => [ep.practiceId, ep.sources[0]?.packName ?? "unknown"]),
  );

  const missingTargets = MULTI_PACK_EVAL_CASES.flatMap((c) =>
    c.targets.filter((target) => !byId.has(target)).map((target) => `${c.id}: ${target}`),
  );
  if (missingTargets.length > 0) {
    throw new Error(`External Store is missing labeled targets:\n${missingTargets.join("\n")}`);
  }

  const corpus = {
    practices: snapshot.practices,
    indexCorpusDigest: indexCorpusDigest(snapshot.practices),
  };
  const cacheRoot = await mkdtemp(join(tmpdir(), "lorelum-multipack-bench-"));
  const results: MultiPackMetrics[] = [];
  try {
    const keywordRankings: string[][] = [];
    for (const item of MULTI_PACK_EVAL_CASES) {
      // eslint-disable-next-line no-await-in-loop -- sequential benchmark measurement.
      const result = await queryContentAddressedKeyword(corpus, cacheRoot, {
        text: item.text,
        limit: 25,
      });
      keywordRankings.push(result.results.map((hit) => hit.practiceId));
    }
    results.push(evaluateRankings("keyword", MULTI_PACK_EVAL_CASES, keywordRankings, packOf));

    const embedUrl = process.env.LORELUM_BENCH_EMBED_URL;
    if (embedUrl) {
      const encodingId =
        process.env.LORELUM_BENCH_ENCODING_ID ??
        createHash("sha256").update(`external-bench-embedding:${embedUrl}`).digest("hex");
      const dimensions = Number(process.env.LORELUM_BENCH_DIMENSIONS ?? "384");
      const embedding: EmbeddingPort = {
        maxBatchSize: 16,
        async embed(inputs) {
          const response = await fetch(embedUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ input: [...inputs] }),
          });
          if (!response.ok) throw new Error(`Embedding HTTP ${response.status}`);
          const body = (await response.json()) as { data: Array<{ embedding: number[] }> };
          return { encodingId, vectors: body.data.map((row) => row.embedding) };
        },
      };
      const execution = createVectorExecution(
        { encodingId, dimensions },
        resolveVectorRetrievalMethod("multi-view-vector"),
      );
      await new ContentAddressedSemanticProgressService(
        corpus,
        cacheRoot,
        execution,
        embedding,
      ).build();
      const pure = createContentAddressedSemanticServices(
        corpus,
        cacheRoot,
        execution,
        embedding,
        "vector",
      );
      const fused = createContentAddressedSemanticServices(
        corpus,
        cacheRoot,
        execution,
        embedding,
        "rrf60",
      );
      const pureRanks: string[][] = [];
      const fusedRanks: string[][] = [];
      for (const item of MULTI_PACK_EVAL_CASES) {
        // eslint-disable-next-line no-await-in-loop -- sequential benchmark measurement.
        const pureRes = await pure.query.query(pure.root, { text: item.text, limit: 25 });
        pureRanks.push(pureRes.results.map((h) => h.practiceId));
        // eslint-disable-next-line no-await-in-loop -- sequential benchmark measurement.
        const fusedRes = await fused.query.query(fused.root, { text: item.text, limit: 25 });
        fusedRanks.push(fusedRes.results.map((h) => h.practiceId));
      }
      results.push(evaluateRankings("multi-view-vector", MULTI_PACK_EVAL_CASES, pureRanks, packOf));
      results.push(evaluateRankings("multi-view-rrf60", MULTI_PACK_EVAL_CASES, fusedRanks, packOf));
    }
  } finally {
    await rm(cacheRoot, { recursive: true, force: true });
  }

  console.log(
    JSON.stringify(
      { mode: "external-store", practices: snapshot.practices.length, results },
      null,
      2,
    ),
  );
}

if (import.meta.main) {
  const storeRoot = process.env.LORELUM_BENCH_STORE_ROOT;
  if (storeRoot) {
    await runExternalStoreBenchmark(storeRoot);
  } else {
    runSyntheticDiagnostics();
  }
}
