import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { EffectivePractice, StorageRoot, StoreSnapshotIdentity } from "../../local-store";
import { canonicalizePractice } from "../../local-store/model";
import { openSqliteConnection } from "../../persistence/database/connection";
import { projectSemanticIndexDatabaseDefinition } from "../../persistence/definitions";
import { embedInBatches, type EmbeddingPort } from "./encoding";
import { SemanticIndexIncompatibleError, SemanticIndexQueryError } from "./errors";
import { initializeSemanticIndex } from "./index/database";
import { metadataFor } from "./index/metadata";
import { createVectorExecution, type VectorExecution } from "./profile";
import { resolveVectorRetrievalMethod } from "./methods/catalog";
import { createSemanticCandidateTraceService, createSemanticQueryService } from "./query-service";

const encodingId = "a".repeat(64);

function identity(rootPath: string, revision = 1): StoreSnapshotIdentity {
  return {
    rootBinding: `test:${rootPath}`,
    generation: revision,
    effectiveRevision: revision,
    manifestDigest: `${revision}`.padStart(64, "0"),
  };
}

function practice(id: string, body = id): EffectivePractice {
  const canonical = canonicalizePractice({
    id,
    title: id,
    stage: "implementation",
    tech_stack: ["typescript"],
    applies_when: body,
    body,
    severity: "warn",
  });
  return { practiceId: id, ...canonical, sources: [] };
}

function detailedPractice(input: {
  readonly id: string;
  readonly title: string;
  readonly stage: string;
  readonly techStack: readonly string[];
  readonly appliesWhen: string;
  readonly body: string;
}): EffectivePractice {
  const canonical = canonicalizePractice({
    id: input.id,
    title: input.title,
    stage: input.stage,
    tech_stack: [...input.techStack],
    applies_when: input.appliesWhen,
    body: input.body,
    severity: "warn",
  });
  return { practiceId: input.id, ...canonical, sources: [] };
}

const domainPractice = detailedPractice({
  id: "react.server.request-dedup-cache",
  title: "Deduplicate Request-Scoped Work",
  stage: "server",
  techStack: ["react"],
  appliesWhen:
    "one server render calls the same request-scoped async work, such as session or record lookup, from more than one component or helper",
  body: "Share one cached result for the request instead of repeating the lookup.",
});

const postPractice = detailedPractice({
  id: "issue-pr-etiquette.pull-request.write-the-pr-body-for-a-cold-reviewer",
  title: "Write the PR Body for a Cold Reviewer",
  stage: "pull-request",
  techStack: ["git"],
  appliesWhen:
    "a PR is about to be opened, and the author must write a body from which a reviewer with none of the author's context can verify the change",
  body: "State the problem, the decision and the evidence in the post itself.",
});

const taskRequest =
  "I am opening a PR that fixes a React cache bug; a reviewer will see it without our chat history, so make the context self-contained.";

function nearTieVectors(text: string): readonly number[] {
  if (text.startsWith("I am opening a PR")) return [1, 0, 0];
  if (text.startsWith("a reviewer") || text.startsWith("so make the context")) return [0, 1, 0];
  if (text.startsWith("Deduplicate Request-Scoped Work")) return [0.82, 0.5, 0.2786];
  if (text.startsWith("Write the PR Body for a Cold Reviewer")) return [0.52, 0.82, 0.2392];
  if (text === "react") return [1, 0, 0];
  if (text === "git") return [0, 1, 0];
  if (text.startsWith("Share one cached result")) return [0.82, 0.5, 0.2786];
  if (text.startsWith("State the problem")) return [0.52, 0.82, 0.2392];
  return [0, 1, 0];
}

function nearTiePort(): EmbeddingPort {
  return {
    maxBatchSize: 8,
    async embed(inputs) {
      return { encodingId, vectors: inputs.map(nearTieVectors) };
    },
  };
}

function vectorFor(text: string): readonly number[] {
  if (text.includes("platform.beta")) return [0, 1];
  if (text.includes("beta query")) return [0, 1];
  return [1, 0];
}

function port(): EmbeddingPort & { readonly calls: readonly string[][] } {
  const calls: string[][] = [];
  return {
    maxBatchSize: 8,
    calls,
    async embed(inputs) {
      calls.push([...inputs]);
      return { encodingId, vectors: inputs.map(vectorFor) };
    },
  };
}

async function withRoot(run: (rootPath: string) => Promise<void>): Promise<void> {
  const rootPath = await mkdtemp(join(tmpdir(), "lorelum-semantic-query-"));
  try {
    await run(rootPath);
  } finally {
    await rm(rootPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

function indexPaths(root: StorageRoot) {
  return {
    directory: root.rootPath,
    active: join(root.rootPath, "active.sqlite"),
    writer: join(root.rootPath, "writer"),
  };
}

async function build(
  rootPath: string,
  practices: readonly EffectivePractice[],
  execution: VectorExecution,
  embedding: EmbeddingPort,
  snapshotIdentity = identity(rootPath),
): Promise<void> {
  const documents = practices.map((item) => execution.method.documentProjection.project(item));
  const flatInputs = documents.flatMap((doc) => doc.inputs.map((input) => input.text));
  const flatVectors =
    flatInputs.length === 0 ? [] : await embedInBatches(execution.profile, embedding, flatInputs);
  let cursor = 0;
  const vectors = documents.map((doc) => {
    const slice = flatVectors.slice(cursor, cursor + doc.inputs.length);
    cursor += doc.inputs.length;
    return slice;
  });
  const paths = indexPaths({ rootPath });
  const connection = openSqliteConnection(
    paths.active,
    projectSemanticIndexDatabaseDefinition.schema,
  );
  try {
    initializeSemanticIndex(
      connection,
      metadataFor(snapshotIdentity, execution.profile, documents.length),
      documents,
      vectors,
    );
  } finally {
    connection.close();
  }
}

function semantic(
  rootPath: string,
  practices: readonly EffectivePractice[],
  execution: VectorExecution,
  embedding: EmbeddingPort,
  snapshotIdentity = identity(rootPath),
) {
  return createSemanticQueryService({
    execution,
    embedding,
    paths: indexPaths,
    identity: snapshotIdentity,
    practices,
  });
}

function semanticTrace(
  rootPath: string,
  practices: readonly EffectivePractice[],
  execution: VectorExecution,
  embedding: EmbeddingPort,
  snapshotIdentity = identity(rootPath),
) {
  return createSemanticCandidateTraceService({
    execution,
    embedding,
    paths: indexPaths,
    identity: snapshotIdentity,
    practices,
  });
}

for (const methodId of ["single-vector", "multi-view-vector"] as const) {
  test(`${methodId} returns complete results with deterministic cosine and ID ordering`, async () => {
    await withRoot(async (rootPath) => {
      const practices = [
        practice("platform.beta"),
        practice("platform.alpha"),
        practice("platform.alpha2"),
      ];
      const embedding = port();
      const execution = createVectorExecution(
        { encodingId, dimensions: 2 },
        resolveVectorRetrievalMethod(methodId),
      );
      await build(rootPath, practices, execution, embedding);

      const result = await semantic(rootPath, practices, execution, embedding).query(
        { rootPath },
        { text: "alpha", limit: 3 },
      );
      expect(result.mode).toBe("semantic");
      expect(result.coverage).toBe("complete");
      expect(result.results.map((hit) => hit.practiceId)).toEqual([
        "platform.alpha",
        "platform.alpha2",
        "platform.beta",
      ]);
      expect(embedding.calls).toHaveLength(2);
    });
  });
}

test("collects N candidates before returning the unchanged top K order", async () => {
  await withRoot(async (rootPath) => {
    const practices = Array.from({ length: 24 }, (_, index) =>
      practice(`platform.item-${String(index).padStart(2, "0")}`),
    );
    const embedding = port();
    const execution = createVectorExecution(
      { encodingId, dimensions: 2 },
      resolveVectorRetrievalMethod("multi-view-vector"),
    );
    await build(rootPath, practices, execution, embedding);

    const trace = await semanticTrace(rootPath, practices, execution, embedding).query(
      { rootPath },
      { text: "baseline query", candidateWidth: 20, resultLimit: 5 },
    );
    const normal = await semantic(rootPath, practices, execution, embedding).query(
      { rootPath },
      { text: "baseline query", limit: 5 },
    );

    expect(trace.candidateIds).toHaveLength(20);
    expect(trace.finalIds).toHaveLength(5);
    expect(trace.finalIds).toEqual(trace.candidateIds.slice(0, 5));
    expect(normal.results.map((hit) => hit.practiceId)).toEqual([...trace.finalIds]);
    expect(Object.keys(normal).sort()).toEqual(["coverage", "mode", "profileId", "results"]);
    expect(trace.candidateIds).toEqual(
      Array.from({ length: 20 }, (_, index) => `platform.item-${String(index).padStart(2, "0")}`),
    );
  });
});

test("candidate width grows with K when K exceeds the ordinary minimum", async () => {
  await withRoot(async (rootPath) => {
    const practices = Array.from({ length: 53 }, (_, index) =>
      practice(`platform.item-${String(index).padStart(2, "0")}`),
    );
    const embedding = port();
    const execution = createVectorExecution(
      { encodingId, dimensions: 2 },
      resolveVectorRetrievalMethod("multi-view-vector"),
    );
    await build(rootPath, practices, execution, embedding);

    const trace = await semanticTrace(rootPath, practices, execution, embedding).query(
      { rootPath },
      { text: "wide query", candidateWidth: 50, resultLimit: 50 },
    );
    const normal = await semantic(rootPath, practices, execution, embedding).query(
      { rootPath },
      { text: "wide query", limit: 50 },
    );

    expect(trace.candidateIds).toHaveLength(50);
    expect(trace.finalIds).toHaveLength(50);
    expect(normal.results.map((hit) => hit.practiceId)).toEqual([...trace.finalIds]);
  });
});

test("rejects an internal benchmark window when K is wider than N", async () => {
  await withRoot(async (rootPath) => {
    const practices = [practice("platform.only")];
    const embedding = port();
    const execution = createVectorExecution(
      { encodingId, dimensions: 2 },
      resolveVectorRetrievalMethod("multi-view-vector"),
    );
    await build(rootPath, practices, execution, embedding);

    await expect(
      semanticTrace(rootPath, practices, execution, embedding).query(
        { rootPath },
        { text: "invalid window", candidateWidth: 1, resultLimit: 2 },
      ),
    ).rejects.toThrow("Semantic candidate width must be at least the result limit");
  });
});

test("empty index does not call the embedding port", async () => {
  await withRoot(async (rootPath) => {
    const embedding = port();
    const execution = createVectorExecution(
      { encodingId, dimensions: 2 },
      resolveVectorRetrievalMethod("multi-view-vector"),
    );
    await build(rootPath, [], execution, embedding);
    const result = await semantic(rootPath, [], execution, embedding).query(
      { rootPath },
      { text: "anything" },
    );
    expect(result).toMatchObject({ mode: "semantic", coverage: "complete", results: [] });
    expect(embedding.calls).toEqual([]);
  });
});

test("rejects an artifact whose snapshot identity does not match the corpus", async () => {
  await withRoot(async (rootPath) => {
    const practices = [practice("platform.only")];
    const embedding = port();
    const execution = createVectorExecution(
      { encodingId, dimensions: 2 },
      resolveVectorRetrievalMethod("multi-view-vector"),
    );
    await build(rootPath, practices, execution, embedding, identity(rootPath, 1));
    await expect(
      semantic(rootPath, practices, execution, embedding, identity(rootPath, 2)).query(
        { rootPath },
        { text: "anything" },
      ),
    ).rejects.toBeInstanceOf(SemanticIndexIncompatibleError);
  });
});

test("candidate digest mismatch is a typed query failure", async () => {
  await withRoot(async (rootPath) => {
    const original = practice("platform.only");
    const embedding = port();
    const execution = createVectorExecution(
      { encodingId, dimensions: 2 },
      resolveVectorRetrievalMethod("multi-view-vector"),
    );
    await build(rootPath, [original], execution, embedding);
    const invalid = { ...original, contentDigest: "f".repeat(64) };
    await expect(
      semantic(rootPath, [invalid], execution, embedding).query({ rootPath }, { text: "anything" }),
    ).rejects.toBeInstanceOf(SemanticIndexQueryError);
  });
});

test("a digest mismatch outside the result limit still fails the attempt", async () => {
  await withRoot(async (rootPath) => {
    const domain = detailedPractice({
      id: "domain.overlap",
      title: "domain",
      stage: "implementation",
      techStack: ["typescript"],
      body: "domain",
      appliesWhen: "domain",
    });
    const current = detailedPractice({
      id: "task.current",
      title: "task",
      stage: "implementation",
      techStack: ["typescript"],
      body: "task",
      appliesWhen: "task",
    });
    const embedding = port();
    const execution = createVectorExecution(
      { encodingId, dimensions: 2 },
      resolveVectorRetrievalMethod("multi-view-vector"),
    );
    await build(rootPath, [domain, current], execution, embedding);
    const request = { text: taskRequest, candidateWidth: 2, resultLimit: 1 };
    const clean = await semanticTrace(rootPath, [domain, current], execution, embedding).query(
      { rootPath },
      request,
    );
    const lowerRanked = clean.candidateIds.find((id) => id !== clean.finalIds[0])!;
    const mutated = [domain, current].map((item) =>
      item.practiceId === lowerRanked ? { ...item, contentDigest: "f".repeat(64) } : item,
    );
    await expect(
      semanticTrace(rootPath, mutated, execution, embedding).query({ rootPath }, request),
    ).rejects.toBeInstanceOf(SemanticIndexQueryError);
  });
});

test("decides on applicability and lets guidance and topic settle a near tie", async () => {
  await withRoot(async (rootPath) => {
    const practices = [domainPractice, postPractice];
    const embedding = nearTiePort();
    const execution = createVectorExecution(
      { encodingId, dimensions: 3 },
      resolveVectorRetrievalMethod("multi-view-vector"),
    );
    await build(rootPath, practices, execution, embedding);

    const taskAware = await semantic(rootPath, practices, execution, embedding).query(
      { rootPath },
      { text: taskRequest, limit: 2 },
    );
    expect(taskAware.results.map((hit) => hit.practiceId)).toEqual([
      postPractice.practiceId,
      domainPractice.practiceId,
    ]);
  });
});

test("candidate and final lists keep one multi-view order inside the requested width", async () => {
  await withRoot(async (rootPath) => {
    const practices = [domainPractice, postPractice];
    const embedding = nearTiePort();
    const execution = createVectorExecution(
      { encodingId, dimensions: 3 },
      resolveVectorRetrievalMethod("multi-view-vector"),
    );
    await build(rootPath, practices, execution, embedding);

    const trace = await semanticTrace(rootPath, practices, execution, embedding).query(
      { rootPath },
      { text: taskRequest, candidateWidth: 2, resultLimit: 1 },
    );
    expect(trace.candidateIds).toEqual([postPractice.practiceId, domainPractice.practiceId]);
    expect(trace.finalIds).toEqual([postPractice.practiceId]);
  });
});

test("does not linearly reward a Practice for having more body views", async () => {
  await withRoot(async (rootPath) => {
    const oneChunk = practice("platform.a-one-chunk", "One focused paragraph.");
    const manyChunks = practice(
      "platform.z-many-chunks",
      "First paragraph.\n\nSecond paragraph.\n\nThird paragraph.",
    );
    const practices = [manyChunks, oneChunk];
    const embedding: EmbeddingPort = {
      maxBatchSize: 8,
      async embed(inputs) {
        return {
          encodingId,
          vectors: inputs.map((text) => {
            if (text === "conceptual request") return [1, 0];
            if (text.startsWith("platform.a-one-chunk")) return [0.5, Math.sqrt(1 - 0.5 ** 2)];
            if (text.startsWith("platform.z-many-chunks")) return [0.45, Math.sqrt(1 - 0.45 ** 2)];
            if (text === "typescript") return [0, 1];
            return [0.9, Math.sqrt(1 - 0.9 ** 2)];
          }),
        };
      },
    };
    const execution = createVectorExecution(
      { encodingId, dimensions: 2 },
      resolveVectorRetrievalMethod("multi-view-vector"),
    );
    await build(rootPath, practices, execution, embedding);

    const result = await semantic(rootPath, practices, execution, embedding).query(
      { rootPath },
      { text: "conceptual request", limit: 2 },
    );

    expect(result.results.map((hit) => hit.practiceId)).toEqual([
      oneChunk.practiceId,
      manyChunks.practiceId,
    ]);
  });
});

test("ranks by cosine even when the query shares more words with the wrong Practice", async () => {
  await withRoot(async (rootPath) => {
    const practices = [domainPractice, postPractice];
    const embedding = nearTiePort();
    const execution = createVectorExecution(
      { encodingId, dimensions: 3 },
      resolveVectorRetrievalMethod("multi-view-vector"),
    );
    await build(rootPath, practices, execution, embedding);

    const service = semantic(rootPath, practices, execution, embedding);
    const result = await service.query({ rootPath }, { text: taskRequest, limit: 2 });
    expect(result.results.map((hit) => hit.practiceId)).toEqual([
      postPractice.practiceId,
      domainPractice.practiceId,
    ]);
  });
});

for (const methodId of ["single-vector", "multi-view-vector"] as const) {
  test(`${methodId} closes its reader after embedding failure`, async () => {
    await withRoot(async (rootPath) => {
      const practices = [practice("platform.resource")];
      const execution = createVectorExecution(
        { encodingId, dimensions: 2 },
        resolveVectorRetrievalMethod(methodId),
      );
      const embedding = port();
      await build(rootPath, practices, execution, embedding);
      const close = spyOn(Database.prototype, "close");
      try {
        const failure: EmbeddingPort = {
          maxBatchSize: 1,
          async embed() {
            throw new SemanticIndexQueryError("injected query encoding failure");
          },
        };
        await expect(
          semantic(rootPath, practices, execution, failure).query(
            { rootPath },
            { text: "resource query" },
          ),
        ).rejects.toBeInstanceOf(SemanticIndexQueryError);
        expect(close).toHaveBeenCalledTimes(1);
      } finally {
        close.mockRestore();
      }
    });
  });
}
