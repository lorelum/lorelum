/* eslint-disable no-await-in-loop -- Wait for each progress state and publish fixture documents in order. */
import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";

import {
  createVectorExecution,
  resolveVectorRetrievalMethod,
  VECTOR_RETRIEVAL_METHOD_IDS,
} from "../semantic";
import type { EffectivePractice } from "../../local-store";
import { createIsolatedProjectSandbox } from "../../project-context/project-sandbox.test-helper";
import { openSqliteConnection } from "../../persistence/database/connection";
import {
  semanticProgressIndexDatabaseDefinition,
  semanticVectorCacheDatabaseDefinition,
} from "../../persistence/definitions";
import { semanticIndexMetadata, semanticVectors } from "../../persistence/schemas/semantic-index";
import { embeddingVectors } from "../../persistence/schemas/semantic-vector-cache";
import { resolveProjectContext } from "../../project-context/resolver";
import { ContentAddressedSemanticProgressService } from "./semantic-progress";
import { createContentAddressedSemanticServices } from "./semantic";
import { contentArtifactVectorCachePaths, contentSemanticIndexPaths } from "./cache";
import { readSharedEmbeddingVectors } from "./vector-cache";

const encodingId = "b".repeat(64);
const methodIds = [...VECTOR_RETRIEVAL_METHOD_IDS];

/** Total embedded views for a corpus; keeps these assertions recipe-agnostic. */
function embeddedViewCount(practices: readonly EffectivePractice[]): number {
  return practices.reduce(
    (total, practice) =>
      total +
      resolveVectorRetrievalMethod("multi-view-vector").documentProjection.project(practice).inputs
        .length,
    0,
  );
}

async function waitFor(check: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await check()) return;
    await Bun.sleep(5);
  }
  throw new Error("Timed out waiting for semantic progress");
}

async function setup(): Promise<{ root: string; cache: string }> {
  const [root, cache] = await Promise.all([
    createIsolatedProjectSandbox("lorelum-project-progress-"),
    mkdtemp(join(tmpdir(), "lorelum-project-progress-cache-")),
  ]);
  const pack = join(root, ".lorelum", "packs", "platform");
  await mkdir(join(pack, "practices"), { recursive: true });
  await writeFile(join(pack, "pack.yaml"), "name: platform\nversion: 1.0.0\n");
  for (const id of ["platform.first", "platform.second"]) {
    await writeFile(
      join(pack, "practices", `${id}.md`),
      `---\nid: ${id}\ntitle: ${id}\nstage: implementation\ntech_stack:\n  - typescript\napplies_when: When building an incrementally indexed project context.\n---\n${id}\n`,
    );
  }
  return { root, cache };
}

test.each(methodIds)(
  "publishes each completed ProjectContext vector batch for partial query before ready (%s)",
  async (methodId) => {
    const { root, cache } = await setup();
    try {
      const snapshot = await resolveProjectContext({
        startDirectory: root,
        storageRoot: { rootPath: join(root, "store") },
        store: {
          async readEffectivePracticeSnapshot() {
            return { practices: [] };
          },
        },
      });
      if (snapshot === undefined) throw new Error("Expected ProjectContext");
      const execution = createVectorExecution(
        { encodingId, dimensions: 2 },
        resolveVectorRetrievalMethod(methodId),
      );
      let releaseSecond!: () => void;
      const second = new Promise<void>((resolve) => {
        releaseSecond = resolve;
      });
      let queryCalls = 0;
      const documentEmbedding = {
        // maxBatchSize bounds views per embed call. The second Practice's views are
        // held until the first Practice is published and queryable.
        maxBatchSize: 1,
        async embed(inputs: readonly string[]) {
          if (inputs.some((text) => text.includes("platform.second"))) await second;
          return { encodingId, vectors: inputs.map(() => [1, 0]) };
        },
      };
      const queryEmbedding = {
        maxBatchSize: 1,
        async embed(inputs: readonly string[]) {
          queryCalls += 1;
          return { encodingId, vectors: inputs.map(() => [1, 0]) };
        },
      };
      const service = new ContentAddressedSemanticProgressService(
        snapshot,
        cache,
        execution,
        documentEmbedding,
        undefined,
        undefined,
        queryEmbedding,
      );

      const build = service.build();
      await waitFor(async () => (await service.status()).indexedPracticeCount === 1);
      const otherExecution = createVectorExecution(
        { encodingId, dimensions: 2 },
        resolveVectorRetrievalMethod(
          methodId === "single-vector" ? "multi-view-vector" : "single-vector",
        ),
      );
      const other = new ContentAddressedSemanticProgressService(
        snapshot,
        cache,
        otherExecution,
        documentEmbedding,
      );
      await expect(other.status()).resolves.toMatchObject({
        state: "missing",
        indexedPracticeCount: 0,
      });
      await expect(other.queryPartial({ text: "incremental project" })).resolves.toBeUndefined();
      await expect(service.queryPartial({ text: "incremental project" })).resolves.toMatchObject({
        indexedPracticeCount: 1,
        totalPracticeCount: 2,
        result: { coverage: "partial", results: [{ practiceId: "platform.first" }] },
      });
      expect(queryCalls).toBe(1);
      releaseSecond();
      await expect(build).resolves.toEqual({
        state: "ready",
        indexedPracticeCount: 2,
        totalPracticeCount: 2,
      });
    } finally {
      await Promise.all([
        rm(root, { recursive: true, force: true }),
        rm(cache, { recursive: true, force: true }),
      ]);
    }
  },
);

test.each(methodIds)(
  "reuses shared vectors when a new ProjectContext artifact keeps the same projection (%s)",
  async (methodId) => {
    const { root, cache } = await setup();
    try {
      const resolve = () =>
        resolveProjectContext({
          startDirectory: root,
          storageRoot: { rootPath: join(root, "store") },
          store: {
            async readEffectivePracticeSnapshot() {
              return { practices: [] };
            },
          },
        });
      const first = await resolve();
      if (first === undefined) throw new Error("Expected ProjectContext");
      const execution = createVectorExecution(
        { encodingId, dimensions: 2 },
        resolveVectorRetrievalMethod(methodId),
      );
      let initialDocumentCalls = 0;
      await new ContentAddressedSemanticProgressService(first, cache, execution, {
        maxBatchSize: 4,
        async embed(inputs) {
          initialDocumentCalls += inputs.length;
          return { encodingId, vectors: inputs.map(() => [1, 0]) };
        },
      }).build();
      expect(initialDocumentCalls).toBe(
        first.practices.reduce(
          (count, practice) =>
            count + execution.method.documentProjection.project(practice).inputs.length,
          0,
        ),
      );

      // Severity changes canonical Practice content but is intentionally outside
      // the semantic projection, so the new corpus gets a fresh artifact while
      // its embeddings are reused by (encodingId, dimensions, normalization, textDigest).
      const firstPractice = join(
        root,
        ".lorelum",
        "packs",
        "platform",
        "practices",
        "platform.first.md",
      );
      const original = await Bun.file(firstPractice).text();
      await writeFile(
        firstPractice,
        original.replace("stage: implementation", "stage: implementation\nseverity: critical"),
      );
      const second = await resolve();
      if (second === undefined) throw new Error("Expected changed ProjectContext");
      expect(second.indexCorpusDigest).not.toBe(first.indexCorpusDigest);

      let secondDocumentCalls = 0;
      await new ContentAddressedSemanticProgressService(second, cache, execution, {
        maxBatchSize: 4,
        async embed(inputs) {
          secondDocumentCalls += inputs.length;
          return { encodingId, vectors: inputs.map(() => [1, 0]) };
        },
      }).build();
      expect(secondDocumentCalls).toBe(0);
    } finally {
      await Promise.all([
        rm(root, { recursive: true, force: true }),
        rm(cache, { recursive: true, force: true }),
      ]);
    }
  },
);

test("shared vectors never cross an encoding contract or changed input text", async () => {
  const { root, cache } = await setup();
  try {
    const resolve = () =>
      resolveProjectContext({
        startDirectory: root,
        storageRoot: { rootPath: join(root, "store") },
        store: {
          async readEffectivePracticeSnapshot() {
            return { practices: [] };
          },
        },
      });
    const first = await resolve();
    if (first === undefined) throw new Error("Expected ProjectContext");
    const execution = createVectorExecution(
      { encodingId, dimensions: 2 },
      resolveVectorRetrievalMethod("multi-view-vector"),
    );
    await new ContentAddressedSemanticProgressService(first, cache, execution, {
      maxBatchSize: 4,
      async embed(inputs) {
        return { encodingId, vectors: inputs.map(() => [1, 0]) };
      },
    }).build();

    const otherEncodingId = "c".repeat(64);
    const otherExecution = createVectorExecution(
      { encodingId: otherEncodingId, dimensions: 2 },
      resolveVectorRetrievalMethod("multi-view-vector"),
    );
    let incompatibleProfileEmbeds = 0;
    await new ContentAddressedSemanticProgressService(first, cache, otherExecution, {
      maxBatchSize: 4,
      async embed(inputs) {
        incompatibleProfileEmbeds += inputs.length;
        return { encodingId: otherEncodingId, vectors: inputs.map(() => [1, 0]) };
      },
    }).build();
    expect(incompatibleProfileEmbeds).toBe(embeddedViewCount(first.practices));

    const changedPractice = join(
      root,
      ".lorelum",
      "packs",
      "platform",
      "practices",
      "platform.first.md",
    );
    await writeFile(
      changedPractice,
      `${await Bun.file(changedPractice).text()}changed projection text\n`,
    );
    const changed = await resolve();
    if (changed === undefined) throw new Error("Expected changed ProjectContext");
    let changedProjectionEmbeds = 0;
    await new ContentAddressedSemanticProgressService(changed, cache, execution, {
      maxBatchSize: 4,
      async embed(inputs) {
        changedProjectionEmbeds += inputs.length;
        return { encodingId, vectors: inputs.map(() => [1, 0]) };
      },
    }).build();
    // Appending body text adds a second body chunk; the existing first body
    // chunk and the task card are unchanged and reused.
    expect(changedProjectionEmbeds).toBe(1);
  } finally {
    await Promise.all([
      rm(root, { recursive: true, force: true }),
      rm(cache, { recursive: true, force: true }),
    ]);
  }
});

test.each(methodIds)(
  "a forced rebuild failure keeps the prior ready artifact queryable (%s)",
  async (methodId) => {
    const { root, cache } = await setup();
    try {
      const snapshot = await resolveProjectContext({
        startDirectory: root,
        storageRoot: { rootPath: join(root, "store") },
        store: {
          async readEffectivePracticeSnapshot() {
            return { practices: [] };
          },
        },
      });
      if (snapshot === undefined) throw new Error("Expected ProjectContext");
      const execution = createVectorExecution(
        { encodingId, dimensions: 2 },
        resolveVectorRetrievalMethod(methodId),
      );
      await new ContentAddressedSemanticProgressService(snapshot, cache, execution, {
        maxBatchSize: 4,
        async embed(inputs) {
          return { encodingId, vectors: inputs.map(() => [1, 0]) };
        },
      }).build();
      const vectors = contentArtifactVectorCachePaths(cache);
      await Promise.all([
        rm(vectors.database, { force: true }),
        rm(`${vectors.database}-wal`, { force: true }),
        rm(`${vectors.database}-shm`, { force: true }),
      ]);
      const replacement = new ContentAddressedSemanticProgressService(snapshot, cache, execution, {
        maxBatchSize: 1,
        async embed() {
          throw new Error("replacement embedding failed");
        },
      });
      await expect(replacement.build({ force: true })).rejects.toThrow(
        "replacement embedding failed",
      );
      await expect(replacement.status()).resolves.toEqual({
        state: "ready",
        indexedPracticeCount: 2,
        totalPracticeCount: 2,
      });
      const retained = createContentAddressedSemanticServices(snapshot, cache, execution, {
        maxBatchSize: 4,
        async embed(inputs) {
          return { encodingId, vectors: inputs.map(() => [1, 0]) };
        },
      });
      await expect(
        retained.query.query(retained.root, { text: "retained artifact" }),
      ).resolves.toMatchObject({
        coverage: "complete",
        results: [{ practiceId: "platform.first" }, { practiceId: "platform.second" }],
      });
    } finally {
      await Promise.all([
        rm(root, { recursive: true, force: true }),
        rm(cache, { recursive: true, force: true }),
      ]);
    }
  },
);

test("cold build embeds document views in calls within the Backend input limit", async () => {
  const { root, cache } = await setup();
  try {
    // Three short Practices project to nine views, more than the Backend's eight-input limit.
    await writeFile(
      join(root, ".lorelum", "packs", "platform", "practices", "platform.third.md"),
      `---\nid: platform.third\ntitle: platform.third\nstage: implementation\ntech_stack:\n  - typescript\napplies_when: When building an incrementally indexed project context.\n---\nplatform.third\n`,
    );
    const snapshot = await resolveProjectContext({
      startDirectory: root,
      storageRoot: { rootPath: join(root, "store") },
      store: {
        async readEffectivePracticeSnapshot() {
          return { practices: [] };
        },
      },
    });
    if (snapshot === undefined) throw new Error("Expected ProjectContext");
    const execution = createVectorExecution(
      { encodingId, dimensions: 2 },
      resolveVectorRetrievalMethod("multi-view-vector"),
    );
    const limit = 8;
    const embedding = {
      maxBatchSize: limit,
      async embed(inputs: readonly string[]) {
        if (inputs.length > limit) throw new Error("embedding.input-invalid");
        return { encodingId, vectors: inputs.map(() => [1, 0]) };
      },
    };
    const service = new ContentAddressedSemanticProgressService(
      snapshot,
      cache,
      execution,
      embedding,
      undefined,
      undefined,
      embedding,
    );

    await expect(service.build()).resolves.toEqual({
      state: "ready",
      indexedPracticeCount: 3,
      totalPracticeCount: 3,
    });
  } finally {
    await Promise.all([
      rm(root, { recursive: true, force: true }),
      rm(cache, { recursive: true, force: true }),
    ]);
  }
});

async function currentSnapshot(root: string) {
  const snapshot = await resolveProjectContext({
    startDirectory: root,
    storageRoot: { rootPath: join(root, "store") },
    store: {
      async readEffectivePracticeSnapshot() {
        return { practices: [] };
      },
    },
  });
  if (snapshot === undefined) throw new Error("Expected ProjectContext");
  return snapshot;
}

test.each(methodIds)(
  "partial coverage excludes Practices missing a required input (%s)",
  async (methodId) => {
    const { root, cache } = await setup();
    try {
      const snapshot = await currentSnapshot(root);
      const execution = createVectorExecution(
        { encodingId, dimensions: 2 },
        resolveVectorRetrievalMethod(methodId),
      );
      let continueBuild = true;
      const embedding = {
        maxBatchSize: 1,
        async embed(inputs: readonly string[]) {
          return { encodingId, vectors: inputs.map(() => [1, 0]) };
        },
      };
      const service = new ContentAddressedSemanticProgressService(
        snapshot,
        cache,
        execution,
        embedding,
        () => continueBuild,
        async () => {
          continueBuild = false;
        },
      );
      await expect(service.build()).resolves.toMatchObject({ indexedPracticeCount: 1 });
      const first = snapshot.practices[0];
      if (first === undefined) throw new Error("Expected first Practice");
      const input = execution.method.documentProjection.project(first).inputs[0];
      if (input === undefined) throw new Error("Expected required input");
      const connection = openSqliteConnection(
        join(
          contentSemanticIndexPaths(cache, snapshot, execution.profile.profileId).directory,
          "progress.sqlite",
        ),
        semanticProgressIndexDatabaseDefinition.schema,
      );
      try {
        connection.orm
          .delete(semanticVectors)
          .where(
            and(
              eq(semanticVectors.practiceId, first.practiceId),
              eq(semanticVectors.inputKey, input.inputKey),
            ),
          )
          .run();
        // Keep structural row-count metadata consistent so this specifically tests
        // required-input coverage, not generic index-integrity rejection.
        connection.orm
          .update(semanticIndexMetadata)
          .set({
            vectorCount:
              execution.method.documentProjection.project(first).inputs.length > 1 ? 1 : 0,
          })
          .run();
      } finally {
        connection.close();
      }
      await expect(service.status()).resolves.toEqual({
        state: "indexing",
        indexedPracticeCount: 0,
        totalPracticeCount: 2,
      });
      await expect(service.queryPartial({ text: "missing input" })).resolves.toBeUndefined();
      await expect(
        new ContentAddressedSemanticProgressService(snapshot, cache, execution, embedding).build(),
      ).resolves.toMatchObject({ state: "ready", indexedPracticeCount: 2 });
    } finally {
      await Promise.all([
        rm(root, { recursive: true, force: true }),
        rm(cache, { recursive: true, force: true }),
      ]);
    }
  },
);

test.each(methodIds)(
  "rejects invalid replacement vectors without replacing the ready artifact (%s)",
  async (methodId) => {
    const { root, cache } = await setup();
    try {
      const snapshot = await currentSnapshot(root);
      const execution = createVectorExecution(
        { encodingId, dimensions: 2 },
        resolveVectorRetrievalMethod(methodId),
      );
      let invalid = false;
      const embedding = {
        maxBatchSize: 8,
        async embed(inputs: readonly string[]) {
          return { encodingId, vectors: inputs.map(() => (invalid ? [2, 0] : [1, 0])) };
        },
      };
      const service = new ContentAddressedSemanticProgressService(
        snapshot,
        cache,
        execution,
        embedding,
      );
      await expect(service.build()).resolves.toMatchObject({ state: "ready" });
      // Force a fresh encode instead of reusing the separately persisted cache.
      await rm(contentArtifactVectorCachePaths(cache).database, { force: true });
      invalid = true;
      await expect(service.build({ force: true })).rejects.toThrow("L2-normalized");
      await expect(service.status()).resolves.toMatchObject({
        state: "ready",
        indexedPracticeCount: snapshot.practices.length,
      });
      const services = createContentAddressedSemanticServices(snapshot, cache, execution, {
        maxBatchSize: 8,
        async embed(inputs) {
          return { encodingId, vectors: inputs.map(() => [1, 0]) };
        },
      });
      await expect(
        services.query.query(services.root, { text: "guidance" }),
      ).resolves.toMatchObject({ coverage: "complete" });
    } finally {
      await Promise.all([
        rm(root, { recursive: true, force: true }),
        rm(cache, { recursive: true, force: true }),
      ]);
    }
  },
);

test.each(methodIds)(
  "ready status leaves corrupt payload errors to query and rebuild restores it (%s)",
  async (methodId) => {
    const { root, cache } = await setup();
    try {
      const snapshot = await currentSnapshot(root);
      const execution = createVectorExecution(
        { encodingId, dimensions: 2 },
        resolveVectorRetrievalMethod(methodId),
      );
      const embedding = {
        maxBatchSize: 8,
        async embed(inputs: readonly string[]) {
          return { encodingId, vectors: inputs.map(() => [1, 0]) };
        },
      };
      const progress = new ContentAddressedSemanticProgressService(
        snapshot,
        cache,
        execution,
        embedding,
      );
      await progress.build();
      const connection = openSqliteConnection(
        contentSemanticIndexPaths(cache, snapshot, execution.profile.profileId).active,
        semanticProgressIndexDatabaseDefinition.schema,
      );
      try {
        connection.orm
          .update(semanticVectors)
          .set({ vector: Buffer.from([0]) })
          .run();
      } finally {
        connection.close();
      }
      await expect(progress.status()).resolves.toMatchObject({
        state: "ready",
        indexedPracticeCount: snapshot.practices.length,
      });
      const services = createContentAddressedSemanticServices(
        snapshot,
        cache,
        execution,
        embedding,
      );
      await expect(services.query.query(services.root, { text: "guidance" })).rejects.toThrow();
      await expect(progress.build({ force: true })).resolves.toMatchObject({ state: "ready" });
      await expect(
        services.query.query(services.root, { text: "guidance" }),
      ).resolves.toMatchObject({ coverage: "complete" });
    } finally {
      await Promise.all([
        rm(root, { recursive: true, force: true }),
        rm(cache, { recursive: true, force: true }),
      ]);
    }
  },
);

test.each(
  methodIds.flatMap((methodId) => [
    { methodId, damage: "non-finite", vector: [Number.NaN, 0] },
    { methodId, damage: "non-unit", vector: [2, 0] },
  ]),
)(
  "forced rebuild repairs numerically invalid shared cache vectors ($methodId, $damage)",
  async ({ methodId, vector }) => {
    const { root, cache } = await setup();
    try {
      const snapshot = await resolveProjectContext({
        startDirectory: root,
        storageRoot: { rootPath: join(root, "store") },
        store: {
          async readEffectivePracticeSnapshot() {
            return { practices: [] };
          },
        },
      });
      if (snapshot === undefined) throw new Error("Expected ProjectContext");
      const execution = createVectorExecution(
        { encodingId, dimensions: 2 },
        resolveVectorRetrievalMethod(methodId),
      );
      const embedding = {
        maxBatchSize: 8,
        async embed(inputs: readonly string[]) {
          return { encodingId, vectors: inputs.map(() => [1, 0]) };
        },
      };
      const progress = new ContentAddressedSemanticProgressService(
        snapshot,
        cache,
        execution,
        embedding,
      );
      await progress.build();
      const input = execution.method.documentProjection.project(snapshot.practices[0]!).inputs[0]!;
      const connection = openSqliteConnection(
        contentArtifactVectorCachePaths(cache).database,
        semanticVectorCacheDatabaseDefinition.schema,
      );
      try {
        connection.orm
          .update(embeddingVectors)
          .set({ vector: Buffer.from(new Float32Array(vector).buffer) })
          .where(
            and(
              eq(embeddingVectors.encodingId, execution.profile.encodingId),
              eq(embeddingVectors.dimensions, execution.profile.dimensions),
              eq(embeddingVectors.normalization, execution.profile.normalization),
              eq(embeddingVectors.textDigest, input.textDigest),
            ),
          )
          .run();
      } finally {
        connection.close();
      }

      await expect(progress.build({ force: true })).resolves.toMatchObject({ state: "ready" });
      const services = createContentAddressedSemanticServices(
        snapshot,
        cache,
        execution,
        embedding,
      );
      const result = await services.query.query(services.root, { text: "guidance" });
      expect(result.coverage).toBe("complete");
      expect(result.results.map((practice) => practice.practiceId).sort()).toEqual([
        "platform.first",
        "platform.second",
      ]);
      const repaired = await readSharedEmbeddingVectors(cache, execution.profile, [
        input.textDigest,
      ]);
      expect(repaired.get(input.textDigest)).toEqual(new Float32Array([1, 0]));
    } finally {
      await Promise.all([
        rm(root, { recursive: true, force: true }),
        rm(cache, { recursive: true, force: true }),
      ]);
    }
  },
);

test("resumed build re-embeds a Practice with a truncated progress vector BLOB instead of publishing corrupt rows", async () => {
  const { root, cache } = await setup();
  try {
    const snapshot = await currentSnapshot(root);
    const execution = createVectorExecution(
      { encodingId, dimensions: 2 },
      resolveVectorRetrievalMethod("single-vector"),
    );
    let failSecond = true;
    let calls = 0;
    const embedding = {
      maxBatchSize: 1,
      async embed(inputs: readonly string[]) {
        calls += 1;
        if (failSecond && calls === 2) {
          throw new Error("stop after first practice");
        }
        return { encodingId, vectors: inputs.map(() => [1, 0]) };
      },
    };
    const progress = new ContentAddressedSemanticProgressService(
      snapshot,
      cache,
      execution,
      embedding,
    );
    await expect(progress.build()).rejects.toThrow("stop after first practice");

    const progressDbPath = join(
      contentSemanticIndexPaths(cache, snapshot, execution.profile.profileId).directory,
      "progress.sqlite",
    );
    const conn = openSqliteConnection(
      progressDbPath,
      semanticProgressIndexDatabaseDefinition.schema,
      { wal: false },
    );
    try {
      conn.orm
        .update(semanticVectors)
        .set({ vector: Buffer.from([1, 2]) })
        .run();
    } finally {
      conn.close();
    }

    failSecond = false;
    await expect(progress.build()).resolves.toMatchObject({
      state: "ready",
      indexedPracticeCount: 2,
    });
    const services = createContentAddressedSemanticServices(snapshot, cache, execution, embedding);
    await expect(services.query.query(services.root, { text: "guidance" })).resolves.toMatchObject({
      coverage: "complete",
    });
  } finally {
    await Promise.all([
      rm(root, { recursive: true, force: true }),
      rm(cache, { recursive: true, force: true }),
    ]);
  }
});

test("queryPartial enforces query limit validation and does not swallow embedding failures", async () => {
  const { root, cache } = await setup();
  try {
    const snapshot = await currentSnapshot(root);
    const execution = createVectorExecution(
      { encodingId, dimensions: 2 },
      resolveVectorRetrievalMethod("single-vector"),
    );
    let calls = 0;
    const partialEmbedding = {
      maxBatchSize: 1,
      async embed(inputs: readonly string[]) {
        calls += 1;
        if (calls === 2) {
          throw new Error("stop after first");
        }
        return { encodingId, vectors: inputs.map(() => [1, 0]) };
      },
    };
    const failingQueryEmbedding = {
      maxBatchSize: 1,
      async embed(): Promise<never> {
        throw new Error("query embed boom");
      },
    };
    const progress = new ContentAddressedSemanticProgressService(
      snapshot,
      cache,
      execution,
      partialEmbedding,
      undefined,
      undefined,
      failingQueryEmbedding,
    );
    await expect(progress.build()).rejects.toThrow("stop after first");
    await expect(progress.queryPartial({ text: "guidance", limit: 0 })).rejects.toThrow();
    await expect(progress.queryPartial({ text: "guidance", limit: 51 })).rejects.toThrow();
    await expect(progress.queryPartial({ text: "guidance" })).rejects.toThrow("query embed boom");
  } finally {
    await Promise.all([
      rm(root, { recursive: true, force: true }),
      rm(cache, { recursive: true, force: true }),
    ]);
  }
});

test("queryVersion and scoringVersion upgrades keep the existing semantic artifact ready with zero document embedding", async () => {
  const { root, cache } = await setup();
  try {
    const snapshot = await currentSnapshot(root);
    const baselineMethod = resolveVectorRetrievalMethod("multi-view-vector");
    const baselineExec = createVectorExecution({ encodingId, dimensions: 2 }, baselineMethod);
    await new ContentAddressedSemanticProgressService(snapshot, cache, baselineExec, {
      maxBatchSize: 8,
      async embed(inputs) {
        return { encodingId, vectors: inputs.map(() => [1, 0]) };
      },
    }).build();

    const upgradedExec = createVectorExecution(
      { encodingId, dimensions: 2 },
      {
        ...baselineMethod,
        queryRecipe: {
          ...baselineMethod.queryRecipe,
          queryVersion: baselineMethod.queryRecipe.queryVersion + 1,
          scoringVersion: baselineMethod.queryRecipe.scoringVersion + 1,
        },
      },
    );
    expect(upgradedExec.profile.profileId).toBe(baselineExec.profile.profileId);

    const upgradedProgress = new ContentAddressedSemanticProgressService(
      snapshot,
      cache,
      upgradedExec,
      {
        maxBatchSize: 8,
        async embed(): Promise<never> {
          throw new Error("upgraded query/scoring must not re-embed documents");
        },
      },
    );
    await expect(upgradedProgress.status()).resolves.toEqual({
      state: "ready",
      indexedPracticeCount: snapshot.practices.length,
      totalPracticeCount: snapshot.practices.length,
    });
    await expect(upgradedProgress.build()).resolves.toEqual({
      state: "ready",
      indexedPracticeCount: snapshot.practices.length,
      totalPracticeCount: snapshot.practices.length,
    });
  } finally {
    await Promise.all([
      rm(root, { recursive: true, force: true }),
      rm(cache, { recursive: true, force: true }),
    ]);
  }
});

test("inserting a paragraph before existing body chunks reuses shifted untouched chunks from shared vector cache", async () => {
  const { root, cache } = await setup();
  try {
    const practicePath = join(root, ".lorelum", "packs", "platform", "practices", "first.md");
    await writeFile(
      practicePath,
      [
        "---",
        "id: platform.first",
        "title: First",
        "stage: implementation",
        "tech_stack: [typescript]",
        "applies_when: When testing shifted chunk reuse.",
        "---",
        "",
        "## Guidance",
        "",
        "Existing paragraph alpha.",
        "",
        "Existing paragraph beta.",
        "",
      ].join("\n"),
    );
    const before = await currentSnapshot(root);
    const execution = createVectorExecution(
      { encodingId, dimensions: 2 },
      resolveVectorRetrievalMethod("multi-view-vector"),
    );
    await new ContentAddressedSemanticProgressService(before, cache, execution, {
      maxBatchSize: 8,
      async embed(inputs) {
        return { encodingId, vectors: inputs.map(() => [1, 0]) };
      },
    }).build();

    // Prepend a new paragraph so alpha/beta shift ordinals 0->1 and 1->2.
    await writeFile(
      practicePath,
      [
        "---",
        "id: platform.first",
        "title: First",
        "stage: implementation",
        "tech_stack: [typescript]",
        "applies_when: When testing shifted chunk reuse.",
        "---",
        "",
        "## Guidance",
        "",
        "Newly prepended paragraph.",
        "",
        "Existing paragraph alpha.",
        "",
        "Existing paragraph beta.",
        "",
      ].join("\n"),
    );
    const after = await currentSnapshot(root);
    const embeddedTexts: string[] = [];
    await new ContentAddressedSemanticProgressService(after, cache, execution, {
      maxBatchSize: 8,
      async embed(inputs) {
        embeddedTexts.push(...inputs);
        return { encodingId, vectors: inputs.map(() => [1, 0]) };
      },
    }).build();
    expect(embeddedTexts).toEqual(["Guidance\n\nNewly prepended paragraph."]);
  } finally {
    await Promise.all([
      rm(root, { recursive: true, force: true }),
      rm(cache, { recursive: true, force: true }),
    ]);
  }
});
