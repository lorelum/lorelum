import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { access, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reactPack, type PackInput } from "@lorelum/format";
import { createLocalStore, StoreRecoveryRequiredError, type StorageRoot } from "../local-store";
import { createPackCandidate } from "../local-store/model";
import { readManifest, writeManifest } from "../local-store/storage/manifest/manifest-store";
import {
  createOperationJournalRecord,
  listOperationJournals,
  writeOperationJournal,
} from "../local-store/storage/journal/operation-journal";
import { openStoreDatabase } from "../local-store/storage/sqlite/database";
import { createQueryService } from "./query-service";
import { contentKeywordIndexPaths, indexCorpusDigest } from "./artifacts/cache";
import { createContentAddressedSemanticServices } from "./artifacts/semantic";
import { createVectorExecution, resolveVectorRetrievalMethod } from "./semantic";

async function withRoot(run: (root: StorageRoot) => Promise<void>): Promise<void> {
  const rootPath = await mkdtemp(join(tmpdir(), "lorelum-query-test-"));
  try {
    await run({ rootPath });
  } finally {
    await rm(rootPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

function candidate(input: PackInput) {
  return createPackCandidate(
    input,
    Object.fromEntries(
      input.practices.map((practice) => [practice.id, `practices/${practice.id}.md`]),
    ),
  ).candidate;
}

function singlePracticePack(packName: string, practiceId: string, text: string): PackInput {
  return {
    pack: { name: packName, version: "1.0.0" },
    practices: [
      {
        id: practiceId,
        title: practiceId,
        stage: "api",
        tech_stack: ["typescript"],
        applies_when: text,
        severity: "warn",
        body: text,
      },
    ],
    decisions: [],
  };
}

test("query-to-get preserves IDs and digest on the public React fixture", async () => {
  await withRoot(async (root) => {
    const store = createLocalStore();
    await store.install(root, candidate(reactPack()));
    const query = createQueryService({ store });
    for (const [text, expected] of [
      ["axios", "react.api.layered-design"],
      ["Redux", "react.state.redux"],
      ["Route guard", "react.auth.guard"],
      ["localStorage", "react.api.layered-design"],
      ["DTO", "react.api.layered-design"],
    ] as const) {
      // eslint-disable-next-line no-await-in-loop -- each case verifies one full query/get pair
      const result = await query.query(root, { text, limit: 1 });
      expect(result.results[0]?.practiceId).toBe(expected);
      // eslint-disable-next-line no-await-in-loop -- get uses the candidate from this query
      const full = await store.getEffectivePractice(root, expected);
      expect(result.results[0]?.contentDigest).toBe(full?.contentDigest);
    }
  });
});

test("fuses the Store snapshot's top 50 branches, reuses its keyword file, and repairs corruption", () =>
  withRoot(async (root) => {
    const store = createLocalStore();
    const id = (i: number) => `platform.method-${String(i).padStart(2, "0")}`;
    const practices = Array.from({ length: 52 }, (_, i) => {
      const text = i === 47 || i === 51 ? "rarebird" : "ordinary";
      return singlePracticePack("platform", id(i), text).practices[0]!;
    });
    await store.install(
      root,
      candidate({ pack: { name: "platform", version: "1.0.0" }, practices, decisions: [] }),
    );
    const snapshot = await store.readEffectivePracticeSnapshot(root);
    const corpus = {
      practices: snapshot.practices,
      indexCorpusDigest: indexCorpusDigest(snapshot.practices),
    };
    const cache = join(root.rootPath, "cache");
    const encodingId = "a".repeat(64);
    const execution = createVectorExecution(
      { encodingId, dimensions: 2 },
      resolveVectorRetrievalMethod("multi-view-vector"),
    );
    const embedding = {
      maxBatchSize: 32,
      async embed(inputs: readonly string[]) {
        return { encodingId, vectors: inputs.map(() => [1, 0]) };
      },
    };
    const pure = createContentAddressedSemanticServices(corpus, cache, execution, embedding);
    const fused = createContentAddressedSemanticServices(
      corpus,
      cache,
      execution,
      embedding,
      "rrf60",
    );
    await pure.index.build(pure.root);
    const query = (limit: number) => fused.query.query(fused.root, { text: "  rarebird  ", limit });
    const active = contentKeywordIndexPaths(cache, corpus).active;
    const baseline = await pure.query.query(pure.root, { text: "rarebird", limit: 5 });
    expect(baseline.results.map((row) => row.practiceId)).toEqual([0, 1, 2, 3, 4].map(id));
    await expect(access(active)).rejects.toThrow();
    const first = await query(5);
    expect(first.results.map((row) => row.practiceId)).toEqual([47, 0, 1, 51, 2].map(id));
    const lexicalOnly = await store.getEffectivePractice(root, id(51));
    expect(first.results[3]?.contentDigest).toBe(lexicalOnly?.contentDigest);
    const before = await stat(active);
    const all = await query(50);
    expect(first.results).toEqual(all.results.slice(0, 5));
    expect((await query(1)).results).toEqual(first.results.slice(0, 1));
    expect((await stat(active)).ino).toBe(before.ino);
    // The second BM25 row lies below K=1. Its digest still needs to trigger repair.
    const database = new Database(active);
    try {
      database
        .query("UPDATE keyword_documents SET content_digest = ? WHERE practice_id = ?")
        .run("bad-digest", id(51));
    } finally {
      database.close();
    }
    expect((await query(1)).results).toEqual(first.results.slice(0, 1));
    const recovered = new Database(active, { readonly: true });
    try {
      expect(
        recovered
          .query("SELECT content_digest FROM keyword_documents WHERE practice_id = ?")
          .get(id(51)),
      ).toEqual({ content_digest: lexicalOnly?.contentDigest });
    } finally {
      recovered.close();
    }
    await writeFile(active, "corrupt sqlite artifact");
    const repaired = await Promise.all([query(5), query(5)]);
    expect(repaired).toEqual([first, first]);
  }));

test("new queries reflect install, upgrade and uninstall without an index migration", async () => {
  await withRoot(async (root) => {
    const store = createLocalStore();
    let fullSnapshots = 0;
    const query = createQueryService({
      store: {
        ...store,
        async readEffectivePracticeSnapshot(...args) {
          fullSnapshots++;
          return store.readEffectivePracticeSnapshot(...args);
        },
      },
    });
    const input = reactPack();
    input.practices[0]!.body = "Zebrafish guidance";
    await store.install(root, candidate(input));
    const first = await query.query(root, { text: "Zebrafish" });
    expect(first.results).toHaveLength(1);
    expect(fullSnapshots).toBe(1);
    input.pack.version = "0.2.0";
    input.practices[0]!.body = "Narwhal guidance";
    await store.upgrade(root, candidate(input));
    expect((await query.query(root, { text: "Zebrafish" })).results).toEqual([]);
    const second = await query.query(root, { text: "Narwhal" });
    expect(second.results).toHaveLength(1);
    expect(second.results[0]?.contentDigest).not.toBe(first.results[0]?.contentDigest);
    expect(fullSnapshots).toBe(1);
    const before = await readManifest(root.rootPath);
    const database = await openStoreDatabase(root.rootPath);
    const tables = () =>
      database.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
    try {
      const beforeTables = tables();
      await query.query(root, { text: "Narwhal" });
      expect(tables()).toEqual(beforeTables);
      expect(await readManifest(root.rootPath)).toEqual(before);
    } finally {
      database.close(true);
    }
    await store.uninstall(root, input.pack.name);
    expect((await query.query(root, { text: "Narwhal" })).results).toEqual([]);
    expect(fullSnapshots).toBe(1);
  });
});

test("successive install-query cycles apply revision deltas without rebuilding the corpus index", async () => {
  await withRoot(async (root) => {
    const store = createLocalStore();
    let fullSnapshots = 0;
    const query = createQueryService({
      store: {
        ...store,
        async readEffectivePracticeSnapshot(...args) {
          fullSnapshots++;
          return store.readEffectivePracticeSnapshot(...args);
        },
      },
    });
    await store.install(root, candidate(singlePracticePack("seed", "seed.initial", "seed")));
    await query.query(root, { text: "seed" });
    for (let index = 1; index <= 3; index++) {
      const term = `incrementalterm${index}`;
      // eslint-disable-next-line no-await-in-loop -- each mutation must advance exactly one revision.
      await store.install(
        root,
        candidate(singlePracticePack(`pack${index}`, `incremental.practice${index}`, term)),
      );
      // eslint-disable-next-line no-await-in-loop -- each query must consume exactly one delta.
      const result = await query.query(root, { text: term, limit: 1 });
      expect(result.results[0]?.practiceId).toBe(`incremental.practice${index}`);
    }
    expect(fullSnapshots).toBe(1);
  });
});

test("query uses the full-read error contract without converging operation journals", async () => {
  await withRoot(async (root) => {
    const store = createLocalStore();
    await store.install(root, candidate(reactPack()));
    const before = await readManifest(root.rootPath);
    const target = {
      ...before,
      generation: before.generation + 1,
      effectiveRevision: before.effectiveRevision + 1,
    };
    const journal = createOperationJournalRecord("reindex", before, target);
    await writeOperationJournal(root.rootPath, journal);
    await writeManifest(root.rootPath, target);
    await expect(
      createQueryService({ store }).query(root, { text: "Redux" }),
    ).rejects.toBeInstanceOf(StoreRecoveryRequiredError);
    expect(await listOperationJournals(root.rootPath)).toEqual([journal.operationId]);
    expect(await readManifest(root.rootPath)).toEqual(target);
  });
});
