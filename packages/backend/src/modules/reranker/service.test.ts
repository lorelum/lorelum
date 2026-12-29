import { expect, test } from "bun:test";
import { DEFAULT_BACKEND_SETTINGS } from "../../config/model";
import { EmbeddingError } from "../embedding/errors";
import type { RerankerRuntime } from "./model";
import { createRerankerService } from "./service";

function createFakeRuntime(
  scoreImpl: (query: string, docs: readonly string[], signal: AbortSignal) => Promise<number[]>,
): { runtime: RerankerRuntime; stopped: () => boolean } {
  let isStopped = false;
  let resolveExit!: () => void;
  const exited = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });
  return {
    stopped: () => isStopped,
    runtime: {
      start: async () => "cpu",
      scoreBatch: scoreImpl,
      stop: async () => {
        isStopped = true;
        resolveExit();
      },
      exited,
    },
  };
}

const sampleCandidates = [
  { practiceId: "frontend.decoy", stage1Rank: 0, cardText: "frontend card" },
  { practiceId: "backend.target", stage1Rank: 2, cardText: "backend card" },
  { practiceId: "backend.helper", stage1Rank: 1, cardText: "helper card" },
];

test("disabled reranker stays disabled, never prepares, and returns [] for lossless Stage-1 fallback", async () => {
  let prepared = false;
  const service = createRerankerService({
    enabled: false,
    settings: DEFAULT_BACKEND_SETTINGS,
    prepareModel: async () => {
      prepared = true;
      return { modelPath: "/tmp/m.gguf", executable: "/tmp/lore-model", buildIdentity: "test" };
    },
    createRuntime: () => createFakeRuntime(async () => [1, 2, 3]).runtime,
  });

  expect(service.status().state).toBe("disabled");
  expect(service.status().enabled).toBe(false);
  const port = service.createQueryRerankerPort();
  expect(await port.rerank({ query: "q", candidates: sampleCandidates, limit: 5 })).toEqual([]);
  await service.load();
  expect(prepared).toBe(false);
  expect(service.status().state).toBe("disabled");
});

test("unloaded reranker triggers non-blocking background preparation once and degrades to [] until ready", async () => {
  let prepareCalls = 0;
  let releasePrepare!: () => void;
  const prepareGate = new Promise<void>((resolve) => {
    releasePrepare = resolve;
  });
  const fake = createFakeRuntime(async () => [-5.0, 3.0, 0.5]);

  const service = createRerankerService({
    enabled: true,
    settings: DEFAULT_BACKEND_SETTINGS,
    prepareModel: async () => {
      prepareCalls++;
      await prepareGate;
      return { modelPath: "/tmp/m.gguf", executable: "/tmp/lore-model", buildIdentity: "test" };
    },
    createRuntime: () => fake.runtime,
  });

  const port = service.createQueryRerankerPort();
  // First query starts background preparation and immediately returns [] (Stage-1 fallback).
  expect(await port.rerank({ query: "q", candidates: sampleCandidates, limit: 5 })).toEqual([]);
  expect(service.status().state).toBe("loading");
  expect(prepareCalls).toBe(1);

  // Subsequent query while loading does not start a second preparation.
  expect(await port.rerank({ query: "q", candidates: sampleCandidates, limit: 5 })).toEqual([]);
  expect(prepareCalls).toBe(1);

  releasePrepare();
  await service.load();
  expect(service.status().state).toBe("ready");

  // Once ready, returns 3:1 RRF blended order promoting backend.target above frontend.decoy.
  const reranked = await port.rerank({ query: "q", candidates: sampleCandidates, limit: 5 });
  expect(reranked.map((r) => r.practiceId)).toEqual([
    "backend.target",
    "backend.helper",
    "frontend.decoy",
  ]);

  await service.unload();
  expect(fake.stopped()).toBe(true);
  expect(service.status().state).toBe("unloaded");
});

test("runtime timeout or failure degrades losslessly to [] and isolates recovery to reranker only", async () => {
  const fake = createFakeRuntime(
    async (_q, _docs, signal) =>
      new Promise<number[]>((_resolve, reject) => {
        signal.addEventListener("abort", () =>
          reject(new EmbeddingError("embedding.deadline-exceeded")),
        );
      }),
  );

  const service = createRerankerService({
    enabled: true,
    timeoutMs: 30,
    settings: DEFAULT_BACKEND_SETTINGS,
    prepareModel: async () => ({
      modelPath: "/tmp/m.gguf",
      executable: "/tmp/lore-model",
      buildIdentity: "test",
    }),
    createRuntime: () => fake.runtime,
  });

  await service.load();
  expect(service.status().state).toBe("ready");

  const port = service.createQueryRerankerPort();
  const result = await port.rerank({ query: "q", candidates: sampleCandidates, limit: 5 });
  expect(result).toEqual([]);
  expect(fake.stopped()).toBe(true);
  expect(service.status().state).toBe("failed");
  expect(service.status().error).toBe("embedding.deadline-exceeded");
});

test("preparation publishes model-preparation activity until loading finishes", async () => {
  const activity: boolean[] = [];
  const fake = createFakeRuntime(async (_q, docs) => docs.map(() => 0));
  const service = createRerankerService({
    enabled: true,
    settings: DEFAULT_BACKEND_SETTINGS,
    onPreparationActivityChange: async (active) => {
      activity.push(active);
    },
    prepareModel: async () => ({
      modelPath: "/tmp/m.gguf",
      executable: "/tmp/lore-model",
      buildIdentity: "test",
    }),
    createRuntime: () => fake.runtime,
  });

  await service.load();
  expect(activity).toEqual([true, false]);
  await service.unload();
});
