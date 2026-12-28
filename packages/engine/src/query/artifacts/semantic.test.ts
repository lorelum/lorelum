import { expect, test } from "bun:test";
import { access, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createVectorExecution,
  resolveVectorRetrievalMethod,
  VECTOR_RETRIEVAL_METHOD_IDS,
} from "../semantic";
import {
  contentKeywordIndexPaths,
  contentSemanticArtifactId,
  contentSemanticIndexPaths,
} from "./cache";
import { KeywordIndexError } from "../errors";
import { createIsolatedProjectSandbox } from "../../project-context/project-sandbox.test-helper";
import { resolveProjectContext } from "../../project-context/resolver";
import {
  createContentAddressedSemanticCandidateTraceService,
  createContentAddressedSemanticServices,
} from "./semantic";
import { ContentAddressedSemanticProgressService } from "./semantic-progress";

const encodingId = "a".repeat(64);
const methodIds = [...VECTOR_RETRIEVAL_METHOD_IDS];

async function fixture(run: (root: string, cache: string) => Promise<void>): Promise<void> {
  const [root, cache] = await Promise.all([
    createIsolatedProjectSandbox("lorelum-project-semantic-"),
    mkdtemp(join(tmpdir(), "lorelum-project-semantic-cache-")),
  ]);
  try {
    await run(root, cache);
  } finally {
    await Promise.all([
      rm(root, { recursive: true, force: true }),
      rm(cache, { recursive: true, force: true }),
    ]);
  }
}

async function writeProject(root: string): Promise<void> {
  const pack = join(root, ".lorelum", "packs", "platform");
  await mkdir(join(pack, "practices"), { recursive: true });
  await writeFile(join(pack, "pack.yaml"), "name: platform\nversion: 1.0.0\n");
  await writeFile(
    join(pack, "practices", "semantic.md"),
    "---\nid: platform.semantic\ntitle: Semantic project index\nstage: implementation\ntech_stack:\n  - typescript\napplies_when: When building a content addressed semantic index.\n---\nUse one reusable local vector.\n",
  );
}

async function writeProjectCorpus(root: string, count: number): Promise<void> {
  const pack = join(root, ".lorelum", "packs", "platform");
  const practices = join(pack, "practices");
  await mkdir(practices, { recursive: true });
  await writeFile(join(pack, "pack.yaml"), "name: platform\nversion: 1.0.0\n");
  await Promise.all(
    Array.from({ length: count }, async (_, index) => {
      const id = "platform.semantic-" + String(index).padStart(2, "0");
      await writeFile(
        join(practices, id.slice("platform.".length) + ".md"),
        "---\nid: " +
          id +
          "\ntitle: Semantic project index " +
          index +
          "\nstage: implementation\ntech_stack:\n  - typescript\napplies_when: When building a content addressed semantic index.\n---\nUse one reusable local vector.\n",
      );
    }),
  );
}

const TASK_FIXTURE_PRACTICES = [
  {
    file: "react-server-cache.md",
    id: "platform.react-server-cache",
    title: "Deduplicate Request-Scoped Work",
    stage: "server",
    techStack: ["react"],
    appliesWhen:
      "one server render calls the same request-scoped async work, such as session or record lookup, from more than one component or helper",
    body: "Share one cached result for the request instead of repeating the lookup.",
  },
  {
    file: "write-pr-body-for-a-cold-reviewer.md",
    id: "platform.write-pr-body-for-a-cold-reviewer",
    title: "Write the PR Body for a Cold Reviewer",
    stage: "pull-request",
    techStack: ["git"],
    appliesWhen:
      "a PR is about to be opened, and the author must write a body from which a reviewer with none of the author's context can verify the change",
    body: "State the problem, the decision and the evidence in the post itself.",
  },
] as const;

async function writeTaskFixtureProject(root: string): Promise<void> {
  const pack = join(root, ".lorelum", "packs", "platform");
  const practices = join(pack, "practices");
  await mkdir(practices, { recursive: true });
  await writeFile(join(pack, "pack.yaml"), "name: platform\nversion: 1.0.0\n");
  for (const entry of TASK_FIXTURE_PRACTICES) {
    await writeFile(
      join(practices, entry.file),
      "---\nid: " +
        entry.id +
        "\ntitle: " +
        entry.title +
        "\nstage: " +
        entry.stage +
        "\ntech_stack:\n" +
        entry.techStack.map((value) => "  - " + value).join("\n") +
        "\napplies_when: " +
        entry.appliesWhen +
        "\n---\n" +
        entry.body +
        "\n",
    );
  }
}

function taskFixtureVector(text: string): readonly number[] {
  if (text.includes("I am opening a PR") && text.includes("a reviewer")) {
    return [0.7071068, 0.7071068, 0];
  }
  if (text.startsWith("I am opening a PR")) return [1, 0, 0];
  if (text.startsWith("a reviewer")) return [0, 1, 0];
  if (text.startsWith("Deduplicate Request-Scoped Work")) return [0.82, 0.5, 0.2786];
  if (text.startsWith("Write the PR Body for a Cold Reviewer")) return [0.52, 0.82, 0.2392];
  if (text === "react") return [1, 0, 0];
  if (text === "git") return [0, 1, 0];
  if (text.startsWith("Share one cached result")) return [0.82, 0.5, 0.2786];
  if (text.startsWith("State the problem")) return [0.52, 0.82, 0.2392];
  return [0, 1, 0];
}

async function snapshot(root: string) {
  const value = await resolveProjectContext({
    startDirectory: root,
    storageRoot: { rootPath: join(root, "store") },
    store: {
      async readEffectivePracticeSnapshot() {
        return { practices: [] };
      },
    },
  });
  if (value === undefined) throw new Error("Expected ProjectContext");
  return value;
}

test.each(methodIds)(
  "builds and queries one immutable ProjectContext semantic artifact (%s)",
  (methodId) =>
    fixture(async (root, cache) => {
      await writeProject(root);
      const current = await snapshot(root);
      const execution = createVectorExecution(
        { encodingId, dimensions: 2 },
        resolveVectorRetrievalMethod(methodId),
      );
      const calls: string[][] = [];
      const embedding = {
        maxBatchSize: 8,
        async embed(inputs: readonly string[]) {
          calls.push([...inputs]);
          return { encodingId, vectors: inputs.map(() => [1, 0]) };
        },
      };
      const progress = new ContentAddressedSemanticProgressService(
        current,
        cache,
        execution,
        embedding,
      );
      const services = createContentAddressedSemanticServices(current, cache, execution, embedding);

      await expect(progress.build()).resolves.toMatchObject({
        state: "ready",
        indexedPracticeCount: 1,
      });
      const result = await services.query.query(services.root, { text: "semantic index" });
      expect(result).toMatchObject({
        mode: "semantic",
        coverage: "complete",
        results: [{ practiceId: "platform.semantic" }],
      });
      expect(calls.flat()).toHaveLength(
        current.practices.reduce(
          (count, practice) =>
            count + execution.method.documentProjection.project(practice).inputs.length,
          0,
        ) + execution.method.projectQuery("semantic index").length,
      );
      await expect(
        access(contentSemanticIndexPaths(cache, current, execution.profile.profileId).active),
      ).resolves.toBeNull();
      await expect(access(join(root, ".lorelum", "cache"))).rejects.toThrow();
    }),
);

test("uses the shared N/K candidate boundary for ProjectContext queries", () =>
  fixture(async (root, cache) => {
    await writeProjectCorpus(root, 24);
    const current = await snapshot(root);
    const execution = createVectorExecution(
      { encodingId, dimensions: 2 },
      resolveVectorRetrievalMethod("multi-view-vector"),
    );
    const embedding = {
      maxBatchSize: 8,
      async embed(inputs: readonly string[]) {
        return { encodingId, vectors: inputs.map(() => [1, 0]) };
      },
    };
    const services = createContentAddressedSemanticServices(current, cache, execution, embedding);
    await new ContentAddressedSemanticProgressService(current, cache, execution, embedding).build();
    const traceService = createContentAddressedSemanticCandidateTraceService(
      current,
      cache,
      execution,
      embedding,
    );

    const trace = await traceService.query(services.root, {
      text: "semantic project index",
      candidateWidth: 20,
      resultLimit: 5,
    });

    expect(trace.candidateIds).toHaveLength(20);
    expect(trace.finalIds).toHaveLength(5);
    expect(trace.finalIds).toEqual(trace.candidateIds.slice(0, 5));
  }));

test("uses the shared multi-view final ordering for ProjectContext queries", () =>
  fixture(async (root, cache) => {
    await writeTaskFixtureProject(root);
    const current = await snapshot(root);
    const execution = createVectorExecution(
      { encodingId, dimensions: 3 },
      resolveVectorRetrievalMethod("multi-view-vector"),
    );
    const embedding = {
      maxBatchSize: 8,
      async embed(inputs: readonly string[]) {
        return { encodingId, vectors: inputs.map(taskFixtureVector) };
      },
    };
    const services = createContentAddressedSemanticServices(current, cache, execution, embedding);
    await new ContentAddressedSemanticProgressService(current, cache, execution, embedding).build();
    const traceService = createContentAddressedSemanticCandidateTraceService(
      current,
      cache,
      execution,
      embedding,
    );

    const trace = await traceService.query(services.root, {
      text: "I am opening a PR that fixes a React cache bug; a reviewer will see it without our chat history",
      candidateWidth: 20,
      resultLimit: 5,
    });

    expect(trace.finalIds[0]).toBe("platform.write-pr-body-for-a-cold-reviewer");
    expect(trace.candidateIds).toEqual([
      "platform.write-pr-body-for-a-cold-reviewer",
      "platform.react-server-cache",
    ]);
  }));

test("uses one semantic artifact identity for equivalent directory snapshots", async () => {
  const [first, second, cache] = await Promise.all([
    createIsolatedProjectSandbox("lorelum-project-semantic-first-"),
    createIsolatedProjectSandbox("lorelum-project-semantic-second-"),
    mkdtemp(join(tmpdir(), "lorelum-project-semantic-cache-")),
  ]);
  try {
    await Promise.all([writeProject(first), writeProject(second)]);
    const [left, right] = await Promise.all([snapshot(first), snapshot(second)]);
    const execution = createVectorExecution(
      { encodingId, dimensions: 2 },
      resolveVectorRetrievalMethod("multi-view-vector"),
    );
    expect(contentSemanticArtifactId(left, execution.profile.profileId)).toBe(
      contentSemanticArtifactId(right, execution.profile.profileId),
    );
  } finally {
    await Promise.all([
      rm(first, { recursive: true, force: true }),
      rm(second, { recursive: true, force: true }),
      rm(cache, { recursive: true, force: true }),
    ]);
  }
});

test("complete artifacts keep independently selected method vectors and query results", () =>
  fixture(async (root, cache) => {
    await writeTaskFixtureProject(root);
    const current = await snapshot(root);
    const create = (methodId: (typeof methodIds)[number], preferPR: boolean) => {
      const execution = createVectorExecution(
        { encodingId, dimensions: 2 },
        resolveVectorRetrievalMethod(methodId),
      );
      const embedding = {
        maxBatchSize: 8,
        async embed(inputs: readonly string[]) {
          return {
            encodingId,
            vectors: inputs.map((text) => {
              if (text === "isolation query") return [1, 0];
              const isPR = text.includes("Cold Reviewer") || text.includes("State the problem");
              return isPR === preferPR ? [1, 0] : [0, 1];
            }),
          };
        },
      };
      return {
        ...createContentAddressedSemanticServices(current, cache, execution, embedding),
        progress: new ContentAddressedSemanticProgressService(current, cache, execution, embedding),
      };
    };
    const single = create("single-vector", false);
    const multi = create("multi-view-vector", true);
    await single.progress.build();
    await expect(multi.progress.status()).resolves.toMatchObject({ state: "missing" });
    await multi.progress.build();
    const request = { text: "isolation query", limit: 1 };
    await expect(single.query.query(single.root, request)).resolves.toMatchObject({
      coverage: "complete",
      results: [{ practiceId: "platform.react-server-cache" }],
    });
    await expect(multi.query.query(multi.root, request)).resolves.toMatchObject({
      coverage: "complete",
      results: [{ practiceId: "platform.write-pr-body-for-a-cold-reviewer" }],
    });
    await expect(single.progress.status()).resolves.toMatchObject({ state: "ready" });
  }));

test("fusion uses only the effective project winner for each keyword match", () =>
  fixture(async (root, cache) => {
    await writeProjectCorpus(root, 24);
    const child = join(root, "child");
    const parent = join(root, ".lorelum", "packs", "platform", "practices");
    const local = join(child, ".lorelum", "packs", "platform", "practices");
    await mkdir(local, { recursive: true });
    await writeFile(join(local, "..", "pack.yaml"), "name: platform\nversion: 1.0.0\n");
    const entry = (id: string, body: string) =>
      `---\nid: platform.${id}\ntitle: Semantic project index\nstage: implementation\ntech_stack:\n  - typescript\napplies_when: When building a semantic index.\n---\n${body}\n`;
    await writeFile(join(parent, "shadow.md"), entry("shadow", "Use updated_at."));
    await writeFile(join(local, "shadow.md"), entry("shadow", "Use the current cursor."));
    await writeFile(join(local, "semantic-16.md"), entry("semantic-16", "Use updated_at."));
    const current = await snapshot(child);
    const execution = createVectorExecution(
      { encodingId, dimensions: 2 },
      resolveVectorRetrievalMethod("multi-view-vector"),
    );
    const embedding = {
      maxBatchSize: 8,
      async embed(inputs: readonly string[]) {
        return { encodingId, vectors: inputs.map(() => [1, 0]) };
      },
    };
    const fused = createContentAddressedSemanticServices(
      current,
      cache,
      execution,
      embedding,
      "rrf60",
    );
    await new ContentAddressedSemanticProgressService(current, cache, execution, embedding).build();
    const updated = await fused.query.query(fused.root, { text: "updated_at", limit: 2 });
    expect(updated.results.map((hit) => hit.practiceId)).toEqual([
      "platform.semantic-16",
      "platform.semantic-00",
    ]);
    const cursor = await fused.query.query(fused.root, { text: "cursor", limit: 1 });
    expect(cursor.results[0]).toMatchObject({
      practiceId: "platform.shadow",
      contentDigest: current.practices.find((row) => row.practiceId === "platform.shadow")!
        .contentDigest,
    });
  }));

test("an unrecoverable keyword cache fails fusion and leaves the pure vector query usable", () =>
  fixture(async (root, cache) => {
    await writeProject(root);
    const current = await snapshot(root);
    const execution = createVectorExecution(
      { encodingId, dimensions: 2 },
      resolveVectorRetrievalMethod("multi-view-vector"),
    );
    const embedding = {
      maxBatchSize: 8,
      async embed(inputs: readonly string[]) {
        return { encodingId, vectors: inputs.map(() => [1, 0]) };
      },
    };
    const pure = createContentAddressedSemanticServices(current, cache, execution, embedding);
    const fused = createContentAddressedSemanticServices(
      current,
      cache,
      execution,
      embedding,
      "rrf60",
    );
    await new ContentAddressedSemanticProgressService(current, cache, execution, embedding).build();
    const paths = contentKeywordIndexPaths(cache, current);
    await mkdir(paths.directory, { recursive: true });
    await writeFile(paths.writer, "blocks the cache writer directory");
    const request = { text: "semantic" };
    await expect(fused.query.query(fused.root, request)).rejects.toBeInstanceOf(KeywordIndexError);
    await expect(pure.query.query(pure.root, request)).resolves.toMatchObject({
      results: [{ practiceId: "platform.semantic" }],
    });
  }));

test("passes bounded structured Stage-1 candidates to an optional Stage-2 reranker seam", () =>
  fixture(async (root, cache) => {
    await writeTaskFixtureProject(root);
    const current = await snapshot(root);
    const execution = createVectorExecution(
      { encodingId, dimensions: 2 },
      resolveVectorRetrievalMethod("multi-view-vector"),
    );
    const embedding = {
      maxBatchSize: 8,
      async embed(inputs: readonly string[]) {
        return { encodingId, vectors: inputs.map(() => [1, 0]) };
      },
    };
    await new ContentAddressedSemanticProgressService(current, cache, execution, embedding).build();

    let observedCard = "";
    let observedCount = 0;
    const reranked = createContentAddressedSemanticServices(
      current,
      cache,
      execution,
      embedding,
      "rrf60",
      undefined,
      {
        candidateWidth: 2,
        reranker: {
          async rerank({ candidates, limit }) {
            observedCount = candidates.length;
            observedCard = candidates[0]!.cardText;
            return [...candidates]
              .reverse()
              .slice(0, limit)
              .map((candidate, index) => ({
                practiceId: candidate.practiceId,
                score: 1 - index * 0.1,
              }));
          },
        },
      },
    );
    const baseline = createContentAddressedSemanticServices(
      current,
      cache,
      execution,
      embedding,
      "rrf60",
    );
    const baseResult = await baseline.query.query(baseline.root, { text: "React cache", limit: 2 });
    const rerankResult = await reranked.query.query(reranked.root, {
      text: "React cache",
      limit: 1,
    });
    expect(observedCount).toBe(2);
    expect(observedCard).toContain("Pack: platform");
    expect(observedCard).toContain("Title:");
    expect(observedCard).toContain("Applies when:");
    expect(rerankResult.results.map((hit) => hit.practiceId)).toEqual([
      baseResult.results[1]!.practiceId,
    ]);

    // Empty reranker response falls back to Stage-1 instead of returning a false empty success,
    // and out-of-width Stage-1 tail IDs returned by a reranker cannot be promoted ahead of the prefix.
    const outOfWidthReranker = createContentAddressedSemanticServices(
      current,
      cache,
      execution,
      embedding,
      "rrf60",
      undefined,
      {
        candidateWidth: 1,
        reranker: {
          async rerank({ candidates }) {
            expect(candidates).toHaveLength(1);
            // Attempting to promote the 2nd Stage-1 item (outside candidateWidth=1) must be ignored.
            return [{ practiceId: baseResult.results[1]!.practiceId, score: 1 }];
          },
        },
      },
    );
    const tailProtectedResult = await outOfWidthReranker.query.query(outOfWidthReranker.root, {
      text: "React cache",
      limit: 2,
    });
    expect(tailProtectedResult.results.map((hit) => hit.practiceId)).toEqual(
      baseResult.results.map((hit) => hit.practiceId),
    );

    const emptyReranker = createContentAddressedSemanticServices(
      current,
      cache,
      execution,
      embedding,
      "rrf60",
      undefined,
      {
        candidateWidth: 1,
        reranker: {
          async rerank({ candidates }) {
            // candidateWidth=1 acts as a strict upper bound even when request.limit is 2.
            expect(candidates).toHaveLength(1);
            return [];
          },
        },
      },
    );
    const fallbackResult = await emptyReranker.query.query(emptyReranker.root, {
      text: "React cache",
      limit: 2,
    });
    expect(fallbackResult.results.map((hit) => hit.practiceId)).toEqual(
      baseResult.results.map((hit) => hit.practiceId),
    );

    // Invalid candidateWidth fails at service creation rather than silently truncating to [].
    for (const invalidWidth of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        createContentAddressedSemanticServices(
          current,
          cache,
          execution,
          embedding,
          "rrf60",
          undefined,
          {
            candidateWidth: invalidWidth,
            reranker: {
              async rerank() {
                return [];
              },
            },
          },
        ),
      ).toThrow("Rerank candidate width must be a positive safe integer");
    }

    // Exceptions thrown by a reranker propagate rather than being silently swallowed.
    const failingReranker = createContentAddressedSemanticServices(
      current,
      cache,
      execution,
      embedding,
      "rrf60",
      undefined,
      {
        candidateWidth: 2,
        reranker: {
          async rerank() {
            throw new Error("reranker boom");
          },
        },
      },
    );
    await expect(
      failingReranker.query.query(failingReranker.root, { text: "React cache", limit: 2 }),
    ).rejects.toThrow("reranker boom");
  }));
