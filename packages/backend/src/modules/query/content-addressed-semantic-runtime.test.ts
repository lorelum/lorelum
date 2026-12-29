import { expect, test } from "bun:test";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTraceId, MemoryLogSink, SinkLogEmitter, TraceDetailLogEmitter } from "@lorelum/log";

import {
  contentKeywordIndexPaths,
  contentArtifactVectorCachePaths,
  indexCorpusDigest,
  createVectorExecution,
  resolveVectorRetrievalMethod,
  type EffectivePractice,
} from "@lorelum/engine";

import { canonicalizePractice } from "../../../../engine/src/local-store/model/canonical-practice";
import { createIsolatedProjectSandbox } from "../../../../engine/src/project-context/project-sandbox.test-helper";

import { EmbeddingError } from "../embedding/errors";
import { createEmbeddingService } from "../embedding/service";
import { HYBRID_ENCODING_ID } from "../embedding/model";
import type { IndexOperation } from "../index/model";
import { createBackendApp } from "../../app";
import { createBackendService } from "../backend/service";
import { PROTOCOL_VERSION } from "../../protocol/constants";
import { DEFAULT_BACKEND_SETTINGS } from "../../config/model";
import { ContentAddressedSemanticRuntime } from "./content-addressed-semantic-runtime";

const encodingId = "c".repeat(64);

// Automatic preparation may fail before the controller returns a preparing response.
// Its debug override must therefore arrive when preparation starts, not after observation.
test.each(["query", "build", "rebuild", "query-join"] as const)(
  "%s keeps trace-scoped debug for automatic preparation failure",
  async (entry) => {
    const directory = await mkdtemp(join(tmpdir(), "lore-auto-preparation-debug-"));
    const sink = new MemoryLogSink();
    const diagnostics = new TraceDetailLogEmitter("info", new SinkLogEmitter(sink));
    const traceId = createTraceId();
    let releasePreparation!: () => void;
    const preparationGate = new Promise<void>((resolve) => {
      releasePreparation = resolve;
    });
    let preparationStarted!: () => void;
    const preparing = new Promise<void>((resolve) => {
      preparationStarted = resolve;
    });
    const resource = {
      kind: "model",
      file: "embedding.modelPath",
      check: "missing",
    } as const;
    const model = createEmbeddingService({
      settings: DEFAULT_BACKEND_SETTINGS,
      diagnostics,
      prepareModel: async (_signal, _progress, preparationDiagnostics) => {
        preparationStarted();
        if (entry === "query-join") await preparationGate;
        preparationDiagnostics.emit({
          level: "debug",
          component: "backend",
          event: "backend.resource.failed",
          resource,
        });
        throw new EmbeddingError("embedding.resource-invalid", undefined, resource);
      },
      createRuntime() {
        throw new Error("Invalid resources must not start a native runtime");
      },
    });
    const identity = {
      rootBinding: "debug-store",
      generation: 0,
      effectiveRevision: 0,
      manifestDigest: "0".repeat(64),
    };
    const runtime = new ContentAddressedSemanticRuntime(
      {
        readSnapshotIdentity: async () => identity,
        readEffectivePracticeSnapshot: async () => ({
          identity,
          practices: [storePractice("debug.preparation")],
        }),
      },
      { encodingId, dimensions: 384 },
      { maxBatchSize: 8, embed: (inputs) => model.embed("document", inputs) },
      { maxBatchSize: 1, embed: (inputs) => model.embed("query", inputs) },
      model,
      undefined,
      diagnostics,
    );
    try {
      const root = { rootPath: join(directory, "store") };
      const target = { kind: "store", cacheRoot: join(directory, "cache") } as const;
      const context = {
        traceId,
        requestId: "request-preparation",
        diagnosticLevel: "debug",
      } as const;
      if (entry === "query-join") {
        const query = { text: "debug preparation" };
        const policy = { maxWaitMs: 0, minCoveragePercent: 0, ranking: "rrf60" } as const;
        await runtime.query(root, target, query, policy);
        await preparing;
        await runtime.query(root, target, query, policy, context);
        releasePreparation();
      } else if (entry === "query") {
        await expect(
          runtime.query(
            root,
            target,
            { text: "debug preparation" },
            {
              maxWaitMs: 1_000,
              minCoveragePercent: 0,
              ranking: "rrf60",
            },
            context,
          ),
        ).rejects.toMatchObject({ code: "embedding.resource-invalid" });
      } else {
        await runtime[entry](root, target, context);
      }
      await runtime.waitForIdle();
      const accepted = sink.records.find(
        (record) => record.message === "trace.preparation.accepted" && record.traceId === traceId,
      );
      expect(accepted).toMatchObject({
        preparationId: expect.any(String),
        requestId: context.requestId,
      });
      expect(sink.records).toContainEqual(
        expect.objectContaining({
          level: "debug",
          message: "backend.resource.failed",
          preparationId: accepted?.preparationId,
          context: { resource },
        }),
      );
      expect(sink.records).toContainEqual(
        expect.objectContaining({
          level: "error",
          message: "backend.preparation.failed",
          context: expect.objectContaining({ resource }),
          error: expect.objectContaining({ name: "EmbeddingError", stack: expect.any(String) }),
        }),
      );
    } finally {
      releasePreparation();
      await runtime.waitForIdle();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

function storePractice(id: string, body = id): EffectivePractice {
  const canonical = canonicalizePractice({
    id,
    title: id,
    stage: "implementation",
    tech_stack: ["typescript"],
    applies_when: body,
    body,
  });
  return Object.freeze({ practiceId: id, ...canonical, sources: Object.freeze([]) });
}

test.each(["retry", "restart", "unavailable"])(
  "hybrid progress after interruption: %s",
  async (scenario) => {
    const cacheRoot = await mkdtemp(join(tmpdir(), "lore-hybrid-"));
    const root = { rootPath: cacheRoot };
    const target = { kind: "store" as const, cacheRoot, retrievalMethod: "single-vector" as const };
    let revision = 1,
      ready = false,
      interrupt = true;
    const cpu: string[] = [],
      mixed: string[] = [];
    const identity = () => ({
      rootBinding: "test",
      generation: revision,
      effectiveRevision: revision,
      manifestDigest: String(revision).repeat(64),
    });
    const port = {
      maxBatchSize: 1,
      async embed(inputs: readonly string[]) {
        cpu.push(...inputs);
        return { encodingId, vectors: [[1, 0]] };
      },
    };
    function restart() {
      return new ContentAddressedSemanticRuntime(
        {
          readSnapshotIdentity: async () => identity(),
          readEffectivePracticeSnapshot: async () => ({
            identity: identity(),
            practices:
              revision === 1
                ? [storePractice("test.initial")]
                : [storePractice("test.first"), storePractice("test.second")],
          }),
        },
        { encodingId, dimensions: 2 },
        port,
        port,
        {
          status: () => ({ state: "ready" }),
          npu: {
            available: () => ready,
            async prepare() {
              ready = revision === 1 || scenario === "restart";
              return ready;
            },
            async embed(inputs) {
              if (!ready || (interrupt && mixed.length))
                throw new EmbeddingError("embedding.npu-failed");
              mixed.push(...inputs);
              return { encodingId: HYBRID_ENCODING_ID, vectors: [[1, 0]] };
            },
          },
          beginModelPreparation() {
            throw new Error("already loaded");
          },
          async waitModelPreparation() {
            throw new Error("already loaded");
          },
        },
      );
    }
    let runtime = restart();
    async function build(force = false) {
      const op = await (force ? runtime.rebuild(root, target) : runtime.build(root, target));
      await runtime.waitForIdle();
      return runtime.indexOperation(op.operationId);
    }
    try {
      await build();
      const initial = await runtime.indexStatus(root, target);
      expect(initial.state).toBe("ready");
      expect(ready).toBe(true);
      expect(cpu).toHaveLength(1);
      cpu.length = 0;
      revision++;
      expect(await build()).toMatchObject({ state: "failed", error: "embedding.npu-failed" });
      const partial = await runtime.indexStatus(root, target);
      expect(partial.state).toBe("stale");
      expect(partial.profileId).not.toBe(initial.profileId);
      expect(mixed).toHaveLength(1);
      ready = interrupt = false;
      if (scenario !== "retry") runtime = restart();
      const status = await runtime.indexStatus(root, target);
      expect(status.state).toBe(scenario === "retry" ? "missing" : "stale");
      expect(ready).toBe(false);
      expect(await build()).toMatchObject({ state: "ready" });
      if (scenario === "restart") {
        expect(cpu).toHaveLength(0);
        expect(mixed).toHaveLength(2);
        expect(mixed[0]).not.toBe(mixed[1]);
        ready = false;
        expect(await runtime.indexStatus(root, target)).toMatchObject({
          state: "ready",
          profileId: partial.profileId,
        });
        await rm(contentArtifactVectorCachePaths(cacheRoot).database);
        expect(await build(true)).toMatchObject({ state: "ready" });
      } else expect(mixed).toHaveLength(1);
      expect(cpu).toHaveLength(2);
      expect(await runtime.indexStatus(root, target)).toMatchObject({
        state: "ready",
        profileId: initial.profileId,
      });
    } finally {
      await rm(cacheRoot, { recursive: true, force: true });
    }
  },
);

test("project query starts indexing and reads the completed semantic artifact", async () => {
  const [root, cache] = await Promise.all([
    createIsolatedProjectSandbox("lorelum-backend-project-runtime-"),
    mkdtemp(join(tmpdir(), "lorelum-backend-project-runtime-cache-")),
  ]);
  try {
    const pack = join(root, ".lorelum", "packs", "platform");
    await mkdir(join(pack, "practices"), { recursive: true });
    await writeFile(join(root, ".lorelum", "config.yaml"), "base: none\n");
    await writeFile(join(pack, "pack.yaml"), "name: platform\nversion: 1.0.0\n");
    await writeFile(
      join(pack, "practices", "query.md"),
      "---\nid: platform.query\ntitle: Project query\nstage: implementation\ntech_stack:\n  - typescript\napplies_when: When querying a project-local Pack.\n---\nUse an incrementally published semantic cache.\n",
    );
    await writeFile(
      join(pack, "practices", "other.md"),
      "---\nid: platform.other\ntitle: Other task\nstage: implementation\ntech_stack:\n  - typescript\napplies_when: When shipping releases.\n---\nPublish the release notes.\n",
    );
    const encoding = { encodingId, dimensions: 2 };
    let releaseEmbedding!: () => void;
    const embeddingGate = new Promise<void>((resolve) => {
      releaseEmbedding = resolve;
    });
    const runtime = new ContentAddressedSemanticRuntime(
      {
        async readSnapshotIdentity() {
          return {
            rootBinding: "test-store",
            generation: 0,
            effectiveRevision: 0,
            manifestDigest: "0".repeat(64),
          };
        },
        async readEffectivePracticeSnapshot() {
          return {
            identity: {
              rootBinding: "test-store",
              generation: 0,
              effectiveRevision: 0,
              manifestDigest: "0".repeat(64),
            },
            practices: [],
          };
        },
      },
      encoding,
      {
        maxBatchSize: 8,
        async embed(inputs) {
          await embeddingGate;
          return { encodingId, vectors: inputs.map(() => [1, 0]) };
        },
      },
      {
        maxBatchSize: 1,
        async embed(inputs) {
          return { encodingId, vectors: inputs.map(() => [1, 0]) };
        },
      },
      {
        beginModelPreparation() {
          throw new Error("model preparation should not be needed");
        },
        async waitModelPreparation() {
          throw new Error("model preparation should not be needed");
        },
      },
    );

    const storageRoot = { rootPath: join(root, "store") };
    const target = { kind: "project" as const, projectRoot: root, cacheRoot: cache };
    const query = { text: "incrementally published cache", limit: 1 };
    const policy = { maxWaitMs: 0, minCoveragePercent: 0, ranking: "rrf60" } as const;
    try {
      // Hold publication explicitly; runner speed must not decide the query state.
      const pending = await runtime.query(storageRoot, target, query, policy);
      expect(pending).toMatchObject({
        state: "indexing",
        indexedPracticeCount: 0,
        totalPracticeCount: 2,
      });
      expect(pending).not.toHaveProperty("emptyReason");
      expect(pending).not.toHaveProperty("ranking");
      releaseEmbedding();
      await runtime.waitForIdle();
      const ready = await runtime.query(storageRoot, target, query, policy);
      expect(ready).toMatchObject({
        mode: "semantic",
        coverage: "complete",
        ranking: "rrf60",
        results: [{ practiceId: "platform.query" }],
      });
      expect(ready).not.toHaveProperty("emptyReason");
      await expect(
        runtime.query(storageRoot, target, query, { ...policy, ranking: "vector" }),
      ).resolves.toMatchObject({
        coverage: "complete",
        ranking: "vector",
        results: [{ practiceId: "platform.other" }],
      });
    } finally {
      releaseEmbedding();
      await runtime.waitForIdle();
    }
  } finally {
    await Promise.all([
      rm(root, { recursive: true, force: true }),
      rm(cache, { recursive: true, force: true }),
    ]);
  }
});

test("ready semantic Store and Project queries report only proven empty corpora", async () => {
  const [storeRoot, storeCache, projectRoot, projectCache] = await Promise.all([
    mkdtemp(join(tmpdir(), "lorelum-backend-empty-store-")),
    mkdtemp(join(tmpdir(), "lorelum-backend-empty-store-cache-")),
    createIsolatedProjectSandbox("lorelum-backend-empty-project-"),
    mkdtemp(join(tmpdir(), "lorelum-backend-empty-project-cache-")),
  ]);
  const identity = {
    rootBinding: "empty-runtime-store",
    generation: 0,
    effectiveRevision: 0,
    manifestDigest: "0".repeat(64),
  } as const;
  let storeSnapshots = 0;
  const store = {
    async readSnapshotIdentity() {
      return identity;
    },
    async readEffectivePracticeSnapshot() {
      storeSnapshots += 1;
      return { identity, practices: [] };
    },
  };
  const embeddingCalls: string[][] = [];
  const embedding = {
    maxBatchSize: 8,
    async embed(inputs: readonly string[]) {
      embeddingCalls.push([...inputs]);
      return { encodingId, vectors: inputs.map(() => [1, 0]) };
    },
  };
  const runtime = new ContentAddressedSemanticRuntime(
    store,
    { encodingId, dimensions: 2 },
    embedding,
    embedding,
    {
      beginModelPreparation() {
        throw new Error("Empty corpora must not prepare a model");
      },
      async waitModelPreparation() {
        throw new Error("Empty corpora must not prepare a model");
      },
    },
  );
  try {
    await mkdir(join(projectRoot, ".lorelum"), { recursive: true });
    await writeFile(join(projectRoot, ".lorelum", "config.yaml"), "base: none\n");
    const root = { rootPath: storeRoot };
    const storeTarget = { kind: "store" as const, cacheRoot: storeCache };
    await runtime.build(root, storeTarget);
    await runtime.waitForIdle();
    await expect(
      runtime.query(
        root,
        storeTarget,
        { text: "empty Store" },
        { maxWaitMs: 0, minCoveragePercent: 0, ranking: "rrf60" },
      ),
    ).resolves.toMatchObject({
      mode: "semantic",
      coverage: "complete",
      ranking: "rrf60",
      results: [],
      emptyReason: "corpus-empty",
    });
    // Snapshot identity matched across build and query, so the full snapshot is read once.
    expect(storeSnapshots).toBe(1);

    const projectTarget = {
      kind: "project" as const,
      projectRoot,
      cacheRoot: projectCache,
    };
    await runtime.build(root, projectTarget);
    await runtime.waitForIdle();
    await expect(
      runtime.query(
        root,
        projectTarget,
        { text: "empty ProjectContext" },
        {
          maxWaitMs: 0,
          minCoveragePercent: 0,
          ranking: "rrf60",
        },
      ),
    ).resolves.toMatchObject({
      mode: "semantic",
      coverage: "complete",
      ranking: "rrf60",
      results: [],
      emptyReason: "corpus-empty",
    });
    expect(embeddingCalls).toEqual([]);
  } finally {
    await runtime.waitForIdle();
    await Promise.all([
      rm(storeRoot, { recursive: true, force: true }),
      rm(storeCache, { recursive: true, force: true }),
      rm(projectRoot, { recursive: true, force: true }),
      rm(projectCache, { recursive: true, force: true }),
    ]);
  }
});

test("uses the Store target when automatic semantic discovery reaches the selected Store root", async () => {
  const [home, cache, runtimeDirectory] = await Promise.all([
    mkdtemp(join(tmpdir(), "lorelum-backend-store-boundary-")),
    mkdtemp(join(tmpdir(), "lorelum-backend-store-boundary-cache-")),
    mkdtemp(join(tmpdir(), "lorelum-backend-store-boundary-runtime-")),
  ]);
  const runtime = await realpath(runtimeDirectory);
  try {
    const storeRoot = join(home, ".lorelum");
    const workingDirectory = join(home, "ordinary", "nested");
    await mkdir(join(storeRoot, "packs", "agentic-coding", "artifact"), { recursive: true });
    await mkdir(workingDirectory, { recursive: true });
    await writeFile(join(storeRoot, "config.yaml"), "backend:\n  requestTimeoutMs: 1\n");
    await writeFile(
      join(storeRoot, "packs", "agentic-coding", "artifact", "pack.yaml"),
      "name: agentic-coding\nversion: 1.0.0\n",
    );
    const encoding = { encodingId, dimensions: 2 };
    const service = new ContentAddressedSemanticRuntime(
      {
        async readSnapshotIdentity() {
          return {
            rootBinding: "store-boundary",
            generation: 0,
            effectiveRevision: 0,
            manifestDigest: "0".repeat(64),
          };
        },
        async readEffectivePracticeSnapshot() {
          return {
            identity: {
              rootBinding: "store-boundary",
              generation: 0,
              effectiveRevision: 0,
              manifestDigest: "0".repeat(64),
            },
            practices: [storePractice("stored.canonical", "canonical Store guidance")],
          };
        },
      },
      encoding,
      {
        maxBatchSize: 8,
        async embed(inputs) {
          return { encodingId, vectors: inputs.map(() => [1, 0]) };
        },
      },
      {
        maxBatchSize: 8,
        async embed(inputs) {
          return { encodingId, vectors: inputs.map(() => [1, 0]) };
        },
      },
      {
        beginModelPreparation() {
          throw new Error("model preparation should not be needed");
        },
        async waitModelPreparation() {
          throw new Error("model preparation should not be needed");
        },
      },
    );
    const request = {
      kind: "project" as const,
      startDirectory: workingDirectory,
      cacheRoot: cache,
    };

    const operation = await service.build({ rootPath: storeRoot }, request);
    if (operation.state !== "queued" && operation.state !== "building") {
      throw new Error("Expected an accepted Store index operation");
    }
    await service.waitForIdle();
    await expect(service.indexOperation(operation.operationId)).resolves.toMatchObject({
      state: "ready",
    });

    const result = await service.query(
      { rootPath: storeRoot },
      request,
      { text: "canonical Store guidance" },
      { maxWaitMs: 1_000, minCoveragePercent: 0, ranking: "vector" },
    );
    expect(result).toMatchObject({
      mode: "semantic",
      coverage: "complete",
      results: [{ practiceId: "stored.canonical" }],
    });
    expect(result).not.toHaveProperty("emptyReason");
    expect(result).not.toHaveProperty("context");
  } finally {
    await Promise.all([
      rm(home, { recursive: true, force: true }),
      rm(cache, { recursive: true, force: true }),
      rm(runtime, { recursive: true, force: true }),
    ]);
  }
});

test.each([false, true])(
  "coalesces rapid edits across NPU readiness change: %s",
  async (switchDevice) => {
    const [root, cache] = await Promise.all([
      createIsolatedProjectSandbox("lorelum-backend-project-coalesce-"),
      mkdtemp(join(tmpdir(), "lorelum-backend-project-coalesce-cache-")),
    ]);
    try {
      const pack = join(root, ".lorelum", "packs", "platform");
      const firstPath = join(pack, "practices", "first.md");
      await mkdir(join(pack, "practices"), { recursive: true });
      await writeFile(join(root, ".lorelum", "config.yaml"), "base: none\n");
      await writeFile(join(pack, "pack.yaml"), "name: platform\nversion: 1.0.0\n");
      await Promise.all(
        [
          ["first", "platform.first"],
          ["second", "platform.second"],
        ].map(([name, id]) =>
          writeFile(
            join(pack, "practices", `${name}.md`),
            `---\nid: ${id}\ntitle: ${name}\nstage: implementation\ntech_stack:\n  - typescript\napplies_when: When coalescing a local target.\n---\n${name}\n`,
          ),
        ),
      );
      const encoding = { encodingId, dimensions: 2 };
      let documentCalls = 0;
      let mixedCalls = 0;
      let ready = false;
      let markFirstDocumentStarted!: () => void;
      const firstDocumentStarted = new Promise<void>((resolve) => {
        markFirstDocumentStarted = resolve;
      });
      let releaseFirst!: () => void;
      const firstBatch = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const runtime = new ContentAddressedSemanticRuntime(
        {
          async readSnapshotIdentity() {
            return {
              rootBinding: "test-store",
              generation: 0,
              effectiveRevision: 0,
              manifestDigest: "0".repeat(64),
            };
          },
          async readEffectivePracticeSnapshot() {
            return {
              identity: {
                rootBinding: "test-store",
                generation: 0,
                effectiveRevision: 0,
                manifestDigest: "0".repeat(64),
              },
              practices: [],
            };
          },
        },
        encoding,
        {
          maxBatchSize: 1,
          async embed(inputs) {
            documentCalls += inputs.length;
            if (inputs.some((text) => text.includes("first"))) {
              markFirstDocumentStarted();
              await firstBatch;
            }
            return { encodingId, vectors: inputs.map(() => [1, 0]) };
          },
        },
        {
          maxBatchSize: 1,
          async embed(inputs) {
            return { encodingId, vectors: inputs.map(() => [1, 0]) };
          },
        },
        {
          npu: {
            available: () => ready,
            async prepare() {
              return ready;
            },
            async embed(inputs) {
              mixedCalls += inputs.length;
              return { encodingId: HYBRID_ENCODING_ID, vectors: inputs.map(() => [1, 0]) };
            },
          },
          beginModelPreparation() {
            throw new Error("model preparation should not be needed");
          },
          async waitModelPreparation() {
            throw new Error("model preparation should not be needed");
          },
        },
      );
      const request = {
        kind: "project" as const,
        projectRoot: root,
        cacheRoot: cache,
        retrievalMethod: "multi-view-vector" as const,
      };
      await expect(
        runtime.query(
          { rootPath: join(root, "store") },
          request,
          { text: "coalesce" },
          { maxWaitMs: 0, minCoveragePercent: 100, ranking: "vector" },
        ),
      ).resolves.toMatchObject({ state: "indexing" });
      await firstDocumentStarted;
      const original = await Bun.file(firstPath).text();
      ready = switchDevice;
      await writeFile(
        firstPath,
        original.replace("stage: implementation", "stage: implementation\nseverity: critical"),
      );
      await expect(
        runtime.query(
          { rootPath: join(root, "store") },
          request,
          { text: "coalesce" },
          { maxWaitMs: 0, minCoveragePercent: 100, ranking: "vector" },
        ),
      ).resolves.toMatchObject({ state: "indexing" });
      releaseFirst();
      await runtime.waitForIdle();
      // Supersession happens between Practices, after both views of the first one.
      // Only the same profile can reuse those two inputs.
      expect(documentCalls).toBe(switchDevice ? 2 : 4);
      expect(mixedCalls).toBe(switchDevice ? 4 : 0);
    } finally {
      await Promise.all([
        rm(root, { recursive: true, force: true }),
        rm(cache, { recursive: true, force: true }),
      ]);
    }
  },
);

test("persists each completed ProjectContext batch for restart-safe source reattachment", async () => {
  const [root, cache] = await Promise.all([
    createIsolatedProjectSandbox("lorelum-backend-project-progress-"),
    mkdtemp(join(tmpdir(), "lorelum-backend-project-progress-cache-")),
  ]);
  const runtime = await realpath(
    await mkdtemp(join(tmpdir(), "lorelum-backend-project-progress-runtime-")),
  );
  try {
    const pack = join(root, ".lorelum", "packs", "platform");
    await mkdir(join(pack, "practices"), { recursive: true });
    await writeFile(join(pack, "pack.yaml"), "name: platform\nversion: 1.0.0\n");
    await Promise.all(
      ["platform.first", "platform.second"].map((id) =>
        writeFile(
          join(pack, "practices", `${id}.md`),
          `---
id: ${id}
title: ${id}
stage: implementation
tech_stack:
  - typescript
applies_when: When persisting an incremental target.
---
${id}
`,
        ),
      ),
    );
    const encoding = { encodingId, dimensions: 2 };
    let releaseSecond!: () => void;
    const second = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let markSecondDocumentStarted!: () => void;
    const secondDocumentStarted = new Promise<void>((resolve) => {
      markSecondDocumentStarted = resolve;
    });
    const service = new ContentAddressedSemanticRuntime(
      {
        async readSnapshotIdentity() {
          return {
            rootBinding: "test-store",
            generation: 0,
            effectiveRevision: 0,
            manifestDigest: "0".repeat(64),
          };
        },
        async readEffectivePracticeSnapshot() {
          return {
            identity: {
              rootBinding: "test-store",
              generation: 0,
              effectiveRevision: 0,
              manifestDigest: "0".repeat(64),
            },
            practices: [],
          };
        },
      },
      encoding,
      {
        maxBatchSize: 1,
        async embed(inputs) {
          if (inputs.some((text) => text.includes("platform.second"))) {
            markSecondDocumentStarted();
            await second;
          }
          return { encodingId, vectors: inputs.map(() => [1, 0]) };
        },
      },
      {
        maxBatchSize: 1,
        async embed(inputs) {
          return { encodingId, vectors: inputs.map(() => [1, 0]) };
        },
      },
      {
        beginModelPreparation() {
          throw new Error("model preparation should not be needed");
        },
        async waitModelPreparation() {
          throw new Error("model preparation should not be needed");
        },
      },
    );
    const result = await service.query(
      { rootPath: join(root, "store") },
      { kind: "project", projectRoot: root, cacheRoot: cache },
      { text: "persisted progress" },
      { maxWaitMs: 0, minCoveragePercent: 100, ranking: "rrf60" },
    );
    if (!("operationId" in result)) throw new Error("Expected an accepted index operation");
    await secondDocumentStarted;
    await expect(service.indexOperation(result.operationId)).resolves.toMatchObject({
      state: "building",
      indexedPracticeCount: 1,
      totalPracticeCount: 2,
    });
    releaseSecond();
    await service.waitForIdle();
  } finally {
    await Promise.all([
      rm(root, { recursive: true, force: true }),
      rm(cache, { recursive: true, force: true }),
      rm(runtime, { recursive: true, force: true }),
    ]);
  }
});

test("returns usable Store progress but waits for publication when complete coverage is required", async () => {
  const cache = await mkdtemp(join(tmpdir(), "lorelum-backend-store-progress-cache-"));
  const secondBatch = Promise.withResolvers<void>();
  let runtime: ContentAddressedSemanticRuntime | undefined;
  try {
    const practices = Object.freeze(
      Array.from({ length: 100 }, (_value, index) =>
        storePractice(`platform.${String(index).padStart(3, "0")}`, `Store Practice ${index}`),
      ),
    );
    const encoding = { encodingId, dimensions: 2 };
    let queryEmbeddings = 0;
    runtime = new ContentAddressedSemanticRuntime(
      {
        async readSnapshotIdentity() {
          return {
            rootBinding: "store-progress",
            generation: 1,
            effectiveRevision: 1,
            manifestDigest: "0".repeat(64),
          };
        },
        async readEffectivePracticeSnapshot() {
          return {
            identity: {
              rootBinding: "store-progress",
              generation: 1,
              effectiveRevision: 1,
              manifestDigest: "0".repeat(64),
            },
            practices,
          };
        },
      },
      encoding,
      {
        maxBatchSize: 50,
        async embed(inputs) {
          if (inputs.some((text) => /platform\.0[5-9]\d/.test(text))) await secondBatch.promise;
          return { encodingId, vectors: inputs.map(() => [1, 0]) };
        },
      },
      {
        maxBatchSize: 1,
        async embed(inputs) {
          queryEmbeddings += 1;
          return { encodingId, vectors: inputs.map(() => [1, 0]) };
        },
      },
      {
        beginModelPreparation() {
          throw new Error("model preparation should not be needed");
        },
        async waitModelPreparation() {
          throw new Error("model preparation should not be needed");
        },
      },
    );
    const root = { rootPath: "/isolated/store-progress" };
    const target = { kind: "store", cacheRoot: cache } as const;
    const request = { text: "Store Practice", limit: 50 };
    const strict = { maxWaitMs: 0, minCoveragePercent: 100, ranking: "rrf60" } as const;
    const result = await runtime.query(root, target, request, {
      maxWaitMs: 1_000,
      minCoveragePercent: 0,
      ranking: "rrf60",
    });
    expect(result).toMatchObject({
      mode: "semantic",
      coverage: "partial",
      ranking: "vector",
      indexedPracticeCount: 50,
      totalPracticeCount: 100,
    });
    if (!("results" in result)) throw new Error("Expected semantic results");
    expect(result.results).toHaveLength(50);
    expect(result.results.every((item) => Number(item.practiceId.slice(-3)) < 50)).toBe(true);
    expect(queryEmbeddings).toBe(1);
    await expect(runtime.query(root, target, request, strict)).resolves.toMatchObject({
      state: "indexing",
      indexedPracticeCount: 50,
    });
    expect(queryEmbeddings).toBe(1);
    secondBatch.resolve();
    await runtime.waitForIdle();
    await expect(runtime.query(root, target, request, strict)).resolves.toMatchObject({
      coverage: "complete",
      ranking: "rrf60",
    });
  } finally {
    secondBatch.resolve();
    await runtime?.waitForIdle();
    await rm(cache, { recursive: true, force: true });
  }
});

test("uses retained Store revision deltas and safely falls back when later history is unavailable", async () => {
  const cache = await mkdtemp(join(tmpdir(), "lorelum-backend-store-delta-cache-"));
  try {
    const first = Object.freeze([
      storePractice("platform.unchanged", "Keep this projection"),
      storePractice("platform.changed", "Original projection"),
    ]);
    const second = Object.freeze([
      first[0]!,
      storePractice("platform.changed", "Changed projection"),
    ]);
    const third = Object.freeze([first[0]!, storePractice("platform.changed", "Third projection")]);
    let revision = 1;
    let practices: readonly EffectivePractice[] = first;
    let documentEmbeddings = 0;
    const encoding = { encodingId, dimensions: 2 };
    const runtime = new ContentAddressedSemanticRuntime(
      {
        async readSnapshotIdentity() {
          return {
            rootBinding: "store-delta",
            generation: revision,
            effectiveRevision: revision,
            manifestDigest: "0".repeat(64),
          };
        },
        async readEffectivePracticeSnapshot() {
          return {
            identity: {
              rootBinding: "store-delta",
              generation: revision,
              effectiveRevision: revision,
              manifestDigest: "0".repeat(64),
            },
            practices,
          };
        },
      },
      encoding,
      {
        maxBatchSize: 8,
        async embed(inputs) {
          documentEmbeddings += inputs.length;
          return { encodingId, vectors: inputs.map(() => [1, 0]) };
        },
      },
      {
        maxBatchSize: 1,
        async embed(inputs) {
          return { encodingId, vectors: inputs.map(() => [1, 0]) };
        },
      },
      {
        beginModelPreparation() {
          throw new Error("model preparation should not be needed");
        },
        async waitModelPreparation() {
          throw new Error("model preparation should not be needed");
        },
      },
    );
    const root = { rootPath: "/isolated/store-delta" };
    const target = {
      kind: "store" as const,
      cacheRoot: cache,
      retrievalMethod: "multi-view-vector" as const,
    };
    const policy = { maxWaitMs: 0, minCoveragePercent: 100, ranking: "vector" } as const;
    // Observe accepted work explicitly; this is not a one-second latency test.
    const queryComplete = async (text: string) => {
      await runtime.query(root, target, { text }, policy);
      await runtime.waitForIdle();
      return runtime.query(root, target, { text }, policy);
    };

    await expect(queryComplete("projection")).resolves.toMatchObject({
      mode: "semantic",
      coverage: "complete",
    });
    expect(documentEmbeddings).toBe(4);

    revision = 2;
    practices = second;
    const updated = await queryComplete("changed");
    expect(updated).toMatchObject({ mode: "semantic", coverage: "complete" });
    if (!("results" in updated)) throw new Error("Expected a semantic query result");
    expect(updated.results.map((result) => result.practiceId)).toContain("platform.changed");
    // applies_when and body both change, so the task-card and body views are new;
    // unchanged views are reused from the shared vector cache.
    expect(documentEmbeddings).toBe(6);

    revision = 3;
    practices = third;
    const recovered = await queryComplete("third");
    expect(recovered).toMatchObject({ mode: "semantic", coverage: "complete" });
    if (!("results" in recovered)) throw new Error("Expected a semantic query result");
    expect(recovered.results).toContainEqual(
      expect.objectContaining({
        practiceId: "platform.changed",
        contentDigest: third[1]!.contentDigest,
      }),
    );
    // The task-card and body views of the changed Practice are missing;
    // the unchanged Practice still hits the vector cache.
    expect(documentEmbeddings).toBe(8);
  } finally {
    await rm(cache, { recursive: true, force: true });
  }
});

test("joins one content-addressed operation for equivalent ordinary directories", async () => {
  const [first, second, cache] = await Promise.all([
    mkdtemp(join(tmpdir(), "lorelum-backend-equivalent-first-")),
    mkdtemp(join(tmpdir(), "lorelum-backend-equivalent-second-")),
    mkdtemp(join(tmpdir(), "lorelum-backend-equivalent-cache-")),
  ]);
  try {
    await Promise.all(
      [first, second].map(async (root) => {
        const pack = join(root, ".lorelum", "packs", "platform");
        await mkdir(join(pack, "practices"), { recursive: true });
        await Promise.all([
          writeFile(join(root, ".lorelum", "config.yaml"), "base: none\n"),
          writeFile(join(pack, "pack.yaml"), "name: platform\nversion: 1.0.0\n"),
          writeFile(
            join(pack, "practices", "shared.md"),
            "---\nid: platform.shared\ntitle: Shared\nstage: implementation\ntech_stack:\n  - typescript\napplies_when: When validating shared content addressing.\n---\nSame Practice body.\n",
          ),
        ]);
      }),
    );
    const encoding = { encodingId, dimensions: 2 };
    // One shared build embeds the task-card and body views once each.
    const sharedInputCount = 2;
    let release!: () => void;
    const block = new Promise<void>((resolve) => {
      release = resolve;
    });
    let documentCalls = 0;
    let markDocumentStarted!: () => void;
    const documentStarted = new Promise<void>((resolve) => {
      markDocumentStarted = resolve;
    });
    const runtime = new ContentAddressedSemanticRuntime(
      {
        async readSnapshotIdentity() {
          return {
            rootBinding: "equivalent-project-store",
            generation: 0,
            effectiveRevision: 0,
            manifestDigest: "0".repeat(64),
          };
        },
        async readEffectivePracticeSnapshot() {
          return {
            identity: {
              rootBinding: "equivalent-project-store",
              generation: 0,
              effectiveRevision: 0,
              manifestDigest: "0".repeat(64),
            },
            practices: [],
          };
        },
      },
      encoding,
      {
        maxBatchSize: 1,
        async embed(inputs) {
          documentCalls += inputs.length;
          markDocumentStarted();
          await block;
          return { encodingId, vectors: inputs.map(() => [1, 0]) };
        },
      },
      {
        maxBatchSize: 1,
        async embed(inputs) {
          return { encodingId, vectors: inputs.map(() => [1, 0]) };
        },
      },
      {
        beginModelPreparation() {
          throw new Error("model preparation should not be needed");
        },
        async waitModelPreparation() {
          throw new Error("model preparation should not be needed");
        },
      },
    );
    const policy = { maxWaitMs: 0, minCoveragePercent: 100, ranking: "rrf60" } as const;
    const firstResult = await runtime.query(
      { rootPath: join(first, "store") },
      { kind: "project", projectRoot: first, cacheRoot: cache },
      { text: "shared" },
      policy,
    );
    await documentStarted;
    const secondResult = await runtime.query(
      { rootPath: join(second, "store") },
      { kind: "project", projectRoot: second, cacheRoot: cache },
      { text: "shared" },
      { ...policy, ranking: "vector" },
    );
    if (!("operationId" in firstResult) || !("operationId" in secondResult)) {
      release();
      throw new Error("Expected accepted operations");
    }
    release();
    await runtime.waitForIdle();
    expect(firstResult).toMatchObject({ state: "indexing" });
    expect(secondResult).toMatchObject({ state: "indexing" });
    expect(secondResult.operationId).toBe(firstResult.operationId);
    expect(documentCalls).toBe(sharedInputCount);
  } finally {
    await Promise.all([
      rm(first, { recursive: true, force: true }),
      rm(second, { recursive: true, force: true }),
      rm(cache, { recursive: true, force: true }),
    ]);
  }
});

test("surfaces a persisted model preparation failure until explicit recovery makes a new attempt safe", async () => {
  const [cache, runtimeDirectory] = await Promise.all([
    mkdtemp(join(tmpdir(), "lorelum-backend-terminal-failure-cache-")),
    realpath(await mkdtemp(join(tmpdir(), "lorelum-backend-terminal-failure-runtime-"))),
  ]);
  try {
    const encoding = { encodingId, dimensions: 2 };
    const practices = Object.freeze([storePractice("platform.failed")]);
    let modelReady = false;
    let preparations = 0;
    const runtime = new ContentAddressedSemanticRuntime(
      {
        async readSnapshotIdentity() {
          return {
            rootBinding: "terminal-failure-store",
            generation: 1,
            effectiveRevision: 1,
            manifestDigest: "0".repeat(64),
          };
        },
        async readEffectivePracticeSnapshot() {
          return {
            identity: {
              rootBinding: "terminal-failure-store",
              generation: 1,
              effectiveRevision: 1,
              manifestDigest: "0".repeat(64),
            },
            practices,
          };
        },
      },
      encoding,
      {
        maxBatchSize: 1,
        async embed(inputs) {
          if (!modelReady) throw new EmbeddingError("embedding.not-loaded");
          return { encodingId, vectors: inputs.map(() => [1, 0]) };
        },
      },
      {
        maxBatchSize: 1,
        async embed(inputs) {
          return { encodingId, vectors: inputs.map(() => [1, 0]) };
        },
      },
      {
        status: () => ({ state: modelReady ? "ready" : "failed" }),
        beginModelPreparation() {
          preparations += 1;
          return {
            preparationId: "0f8fad5b-d9cb-469f-a165-70867728950e",
            status: {
              state: "loading",
              encodingId,
              device: "cpu",
              dimensions: 384,
              threads: 1,
              progress: { phase: "downloading" },
            },
          };
        },
        async waitModelPreparation() {
          if (!modelReady) throw new EmbeddingError("embedding.download-failed");
          return { state: "ready", encodingId, device: "cpu", dimensions: 384, threads: 1 };
        },
      },
    );
    const root = { rootPath: "/isolated/terminal-failure-store" };
    const target = { kind: "store" as const, cacheRoot: cache };
    const query = { text: "terminal failure" };
    const policy = { maxWaitMs: 1_000, minCoveragePercent: 100, ranking: "rrf60" } as const;

    const failedOp = await runtime.build(root, target);
    await runtime.waitForIdle();
    await expect(runtime.indexOperation(failedOp.operationId)).resolves.toEqual({
      operationId: failedOp.operationId,
      state: "failed",
      error: "embedding.download-failed",
    });

    await expect(
      runtime.query(root, target, query, { ...policy, maxWaitMs: 0 }),
    ).rejects.toMatchObject({ code: "embedding.download-failed" });
    expect(preparations).toBe(1);

    modelReady = true;
    await expect(runtime.query(root, target, query, policy)).resolves.toMatchObject({
      mode: "semantic",
      coverage: "complete",
    });
  } finally {
    await Promise.all([
      rm(cache, { recursive: true, force: true }),
      rm(runtimeDirectory, { recursive: true, force: true }),
    ]);
  }
});

test("one runtime isolates method artifacts and preserves accepted operation targets on its shared queue", async () => {
  const cacheRoot = await mkdtemp(join(tmpdir(), "lorelum-backend-method-cache-"));
  const encoding = { encodingId, dimensions: 2 };
  const single = createVectorExecution(encoding, resolveVectorRetrievalMethod("single-vector"));
  const multi = createVectorExecution(encoding, resolveVectorRetrievalMethod("multi-view-vector"));
  const practices = Object.freeze([storePractice("platform.method", "Method-isolated content")]);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  let documentInputs = 0;
  let activeBatches = 0;
  let maxActiveBatches = 0;
  const queryInputs: string[][] = [];
  const runtime = new ContentAddressedSemanticRuntime(
    {
      async readSnapshotIdentity() {
        return {
          rootBinding: "methods",
          generation: 1,
          effectiveRevision: 1,
          manifestDigest: "0".repeat(64),
        };
      },
      async readEffectivePracticeSnapshot() {
        return {
          identity: {
            rootBinding: "methods",
            generation: 1,
            effectiveRevision: 1,
            manifestDigest: "0".repeat(64),
          },
          practices,
        };
      },
    },
    encoding,
    {
      maxBatchSize: 1,
      async embed(inputs) {
        documentInputs += inputs.length;
        activeBatches += 1;
        maxActiveBatches = Math.max(maxActiveBatches, activeBatches);
        markStarted();
        try {
          await gate;
          return { encodingId, vectors: inputs.map(() => [1, 0]) };
        } finally {
          activeBatches -= 1;
        }
      },
    },
    {
      maxBatchSize: 8,
      async embed(inputs) {
        queryInputs.push([...inputs]);
        return { encodingId, vectors: inputs.map(() => [1, 0]) };
      },
    },
    {
      beginModelPreparation() {
        throw new Error("No preparation expected");
      },
      async waitModelPreparation() {
        throw new Error("No preparation expected");
      },
    },
  );
  const root = { rootPath: "/isolated/methods" };
  const defaultTarget = { kind: "store" as const, cacheRoot };
  const singleTarget = { ...defaultTarget, retrievalMethod: "single-vector" as const };
  const multiTarget = { ...defaultTarget, retrievalMethod: "multi-view-vector" as const };
  const policy = { maxWaitMs: 0, minCoveragePercent: 100, ranking: "vector" } as const;
  const secret = "method-runtime-test-secret";
  const instance = createBackendApp({
    backend: createBackendService({
      identity: {
        instanceId: "method-runtime-test",
        buildIdentity: "method-runtime-build",
        protocolVersion: PROTOCOL_VERSION,
      },
      build: {
        toolVersion: "test-version",
        revision: null,
        dirty: null,
        buildKind: "source",
        buildIdentity: "method-runtime-build",
      },
      secret,
      onStop: () => undefined,
    }),
    keywordQueryService: {
      async query() {
        throw new Error("Semantic requests must not use keyword retrieval");
      },
    },
    semanticRuntime: runtime,
  });
  const request = (path: string, payload?: unknown) =>
    new Request(`http://127.0.0.1/internal/v1/${path}`, {
      method: payload === undefined ? "GET" : "POST",
      headers: {
        host: "127.0.0.1:26186",
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
      },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
  try {
    const original = await runtime.build(root, defaultTarget);
    await started;
    const joined = await runtime.build(root, multiTarget);
    expect(joined.operationId).toBe(original.operationId);
    const httpJoined = await instance.handle(
      request("index/build", { storageRoot: root.rootPath, cacheRoot }),
    );
    expect(httpJoined.status).toBe(202);
    expect(await httpJoined.json()).toMatchObject({ operationId: original.operationId });
    const next = await runtime.build(root, singleTarget);
    expect(next.operationId).not.toBe(original.operationId);
    await expect(runtime.indexStatus(root, singleTarget)).resolves.toMatchObject({
      state: "indexing",
      profileId: single.profile.profileId,
      operationId: next.operationId,
    });
    await expect(runtime.indexStatus(root, multiTarget)).resolves.toMatchObject({
      state: "indexing",
      profileId: multi.profile.profileId,
      operationId: original.operationId,
    });
    const httpStatus = await instance.handle(
      request(`index/status?${new URLSearchParams({ storageRoot: root.rootPath, cacheRoot })}`),
    );
    expect(httpStatus.status).toBe(200);
    expect(await httpStatus.json()).toMatchObject({
      state: "indexing",
      profileId: multi.profile.profileId,
      operationId: original.operationId,
    });
    await expect(runtime.indexOperation(original.operationId)).resolves.toMatchObject({
      state: "building",
    });
    release();
    await runtime.waitForIdle();
    expect(maxActiveBatches).toBe(1);
    expect(documentInputs).toBe(
      multi.method.documentProjection.project(practices[0]!).inputs.length + 1,
    );
    await expect(runtime.indexOperation(original.operationId)).resolves.toMatchObject({
      state: "ready",
      index: { profileId: multi.profile.profileId },
    });
    await expect(runtime.indexOperation(next.operationId)).resolves.toMatchObject({
      state: "ready",
      index: { profileId: single.profile.profileId },
    });
    const query = { text: "First task. Second task." };
    await expect(runtime.query(root, singleTarget, query, policy)).resolves.toMatchObject({
      mode: "semantic",
      coverage: "complete",
      ranking: "vector",
      profileId: single.profile.profileId,
      results: [{ practiceId: "platform.method" }],
    });
    expect(queryInputs.at(-1)).toEqual([query.text]);
    await expect(runtime.query(root, defaultTarget, query, policy)).resolves.toMatchObject({
      mode: "semantic",
      coverage: "complete",
      profileId: multi.profile.profileId,
      results: [{ practiceId: "platform.method" }],
    });
    expect(queryInputs.at(-1)).toEqual(
      multi.method.projectQuery(query.text).map((input) => input.text),
    );
    const httpQuery = await instance.handle(
      request("query", {
        storageRoot: root.rootPath,
        query: { ...query, cacheRoot, maxWaitMs: 0, minCoveragePercent: 100 },
      }),
    );
    expect(httpQuery.status).toBe(200);
    expect(await httpQuery.json()).toMatchObject({
      mode: "semantic",
      coverage: "complete",
      ranking: "rrf60",
      profileId: multi.profile.profileId,
      results: [{ practiceId: "platform.method" }],
    });
    const keywordPaths = contentKeywordIndexPaths(cacheRoot, {
      indexCorpusDigest: indexCorpusDigest(practices),
    });
    await rm(keywordPaths.directory, { recursive: true });
    await writeFile(keywordPaths.directory, "a file prevents recreating this cache directory");
    const failed = await instance.handle(
      request("query", { storageRoot: root.rootPath, query: { ...query, cacheRoot } }),
    );
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({
      error: { code: "query.failed", message: expect.stringContaining("--mode multi-view-vector") },
    });
    expect(queryInputs.at(-1)).toEqual(
      multi.method.projectQuery(query.text).map((input) => input.text),
    );
    const pure = await instance.handle(
      request("query", {
        storageRoot: root.rootPath,
        query: { ...query, cacheRoot, retrievalMethod: "multi-view-vector" },
      }),
    );
    expect(pure.status).toBe(200);
    expect(await pure.json()).toMatchObject({
      ranking: "vector",
      profileId: multi.profile.profileId,
      results: [{ practiceId: "platform.method" }],
    });
    await expect(runtime.query(root, singleTarget, query, policy)).resolves.toMatchObject({
      mode: "semantic",
      profileId: single.profile.profileId,
    });
    const reused = await runtime.build(root, singleTarget);
    expect(reused.state).toBe("ready");
    expect(documentInputs).toBe(
      multi.method.documentProjection.project(practices[0]!).inputs.length + 1,
    );
    await expect(runtime.indexOperation(original.operationId)).resolves.toMatchObject({
      state: "ready",
      index: { profileId: multi.profile.profileId },
    });
    const rebuilt = await runtime.rebuild(root, singleTarget);
    await runtime.waitForIdle();
    await expect(runtime.indexOperation(rebuilt.operationId)).resolves.toMatchObject({
      state: "ready",
      index: { profileId: single.profile.profileId },
    });
    await expect(runtime.indexOperation(original.operationId)).resolves.toMatchObject({
      state: "ready",
      index: { profileId: multi.profile.profileId },
    });
    const httpRebuilt = await instance.handle(
      request("index/rebuild", { storageRoot: root.rootPath, cacheRoot }),
    );
    expect(httpRebuilt.status).toBe(202);
    const defaultRebuild = (await httpRebuilt.json()) as IndexOperation;
    await runtime.waitForIdle();
    await expect(runtime.indexOperation(defaultRebuild.operationId)).resolves.toMatchObject({
      state: "ready",
      index: { profileId: multi.profile.profileId },
    });
    await expect(runtime.indexStatus(root, singleTarget)).resolves.toMatchObject({
      state: "ready",
      profileId: single.profile.profileId,
    });
  } finally {
    release();
    await runtime.waitForIdle();
    await rm(cacheRoot, { recursive: true, force: true });
  }
});

test.each(
  (["single-vector", "multi-view-vector"] as const).flatMap((method) =>
    (["effective", "source-only", "root"] as const).map((mutation) => ({ method, mutation })),
  ),
)(
  "Store query observes $mutation commits without mixing targets ($method)",
  async ({ method, mutation }) => {
    const cacheRoot = await mkdtemp(join(tmpdir(), "lorelum-store-freshness-"));
    let identity = {
      rootBinding: "store-freshness",
      generation: 1,
      effectiveRevision: 1,
      manifestDigest: "1".repeat(64),
    };
    let practices: readonly EffectivePractice[] = [storePractice("platform.original")];
    let mutateOnQuery = true;
    const runtime = new ContentAddressedSemanticRuntime(
      {
        async readSnapshotIdentity() {
          return identity;
        },
        async readEffectivePracticeSnapshot() {
          return { identity, practices };
        },
      },
      { encodingId, dimensions: 2 },
      {
        maxBatchSize: 8,
        async embed(inputs) {
          return { encodingId, vectors: inputs.map(() => [1, 0]) };
        },
      },
      {
        maxBatchSize: 8,
        async embed(inputs) {
          if (mutateOnQuery) {
            mutateOnQuery = false;
            identity = {
              rootBinding: mutation === "root" ? "replacement-store" : identity.rootBinding,
              generation: 2,
              effectiveRevision: mutation === "effective" ? 2 : 1,
              manifestDigest: "2".repeat(64),
            };
            if (mutation !== "source-only") practices = [storePractice("platform.current")];
          }
          return { encodingId, vectors: inputs.map(() => [1, 0]) };
        },
      },
      {
        beginModelPreparation() {
          throw new Error("Unexpected model preparation");
        },
        async waitModelPreparation() {
          throw new Error("Unexpected model preparation");
        },
      },
    );
    const root = { rootPath: "/isolated/store-freshness" };
    const target = { kind: "store" as const, cacheRoot, retrievalMethod: method };
    const policy = {
      maxWaitMs: 0,
      minCoveragePercent: 100,
      ranking: method === "multi-view-vector" ? ("rrf60" as const) : ("vector" as const),
    };
    try {
      await runtime.build(root, target);
      await runtime.waitForIdle();
      const first = await runtime.query(root, target, { text: "current guidance" }, policy);
      if (mutation === "source-only") {
        expect(first).toMatchObject({
          coverage: "complete",
          results: [{ practiceId: "platform.original" }],
        });
        await expect(runtime.build(root, target)).resolves.toMatchObject({ state: "ready" });
      } else {
        if ("results" in first) {
          expect(first.results.map((result) => result.practiceId)).not.toContain(
            "platform.original",
          );
        } else {
          expect(first).toMatchObject({ state: "indexing" });
        }
        await runtime.waitForIdle();
        await expect(
          runtime.query(root, target, { text: "current guidance" }, policy),
        ).resolves.toMatchObject({
          coverage: "complete",
          results: [{ practiceId: "platform.current" }],
        });
      }
    } finally {
      await runtime.waitForIdle();
      await rm(cacheRoot, { recursive: true, force: true });
    }
  },
);
