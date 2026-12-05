import { expect, test } from "bun:test";
import { DEFAULT_BACKEND_SETTINGS } from "../../config/model";
import { EmbeddingError } from "./errors";
import type { EmbeddingRuntime, PreparedEmbeddingResources } from "./model";
import { createEmbeddingService } from "./service";

const prepared: PreparedEmbeddingResources = {
  modelPath: "fixture-model",
  executable: "fixture-native",
  buildIdentity: "fixture-build",
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function fixture(overrides: Partial<EmbeddingRuntime> = {}, settings = DEFAULT_BACKEND_SETTINGS) {
  const end = deferred<void>();
  let starts = 0;
  let stops = 0;
  const encoded: (readonly string[])[] = [];
  const runtime: EmbeddingRuntime = {
    async start() {
      starts++;
    },
    async encodeBatch(inputs) {
      encoded.push(inputs);
      return inputs.map(() => [1, ...Array<number>(383).fill(0)]);
    },
    async stop() {
      stops++;
      end.resolve();
    },
    exited: end.promise,
    ...overrides,
  };
  const service = createEmbeddingService({
    createRuntime: () => runtime,
    settings,
  });
  return { service, encoded, end, starts: () => starts, stops: () => stops };
}

test("concurrent load shares one task and ready load reuses the process", async () => {
  const f = fixture();
  const first = f.service.load();
  expect(f.service.load()).toBe(first);
  expect((await first).state).toBe("ready");
  await f.service.load();
  expect(f.starts()).toBe(1);
  await f.service.unload();
  expect(f.service.status().state).toBe("unloaded");
});

test("passes the input batch to the runtime unchanged and preserves order", async () => {
  const f = fixture();
  const longInput = "token ".repeat(3_000);
  await f.service.load();
  const result = await f.service.embed("document", ["  source\n", longInput]);
  expect(f.encoded).toEqual([["  source\n", longInput]]);
  expect(result.vectors).toHaveLength(2);
  await f.service.unload();
});

test("automatic and explicit configured preparation share a stable daemon-owned task", async () => {
  const pending = deferred<PreparedEmbeddingResources>();
  const f = fixture();
  let prepares = 0;
  let starts = 0;
  const service = createEmbeddingService({
    settings: DEFAULT_BACKEND_SETTINGS,
    prepareModel: async (_signal, progress) => {
      prepares++;
      progress({ phase: "downloading", downloadedBytes: 1 });
      return pending.promise;
    },
    createRuntime: () => ({
      start: async () => {
        starts++;
      },
      encodeBatch: async () => [],
      stop: async () => {},
      exited: f.end.promise,
    }),
  });
  const first = service.beginModelPreparation();
  expect(first.status.state).toBe("loading");
  expect(service.beginModelPreparation().preparationId).toBe(first.preparationId);
  service.beginLoad();
  const explicit = service.load();
  const continuation = service.waitModelPreparation(first.preparationId);
  await Promise.resolve();
  expect(service.modelPreparation(first.preparationId).status.progress?.phase).toBe("downloading");
  await expect(service.embedQuery(["query"])).rejects.toMatchObject({
    code: "embedding.not-loaded",
  });
  pending.resolve(prepared);
  await explicit;
  expect((await continuation).state).toBe("ready");
  expect(service.beginModelPreparation().preparationId).toBe(first.preparationId);
  expect(prepares).toBe(1);
  expect(starts).toBe(1);
  await service.unload();
  expect(() => service.modelPreparation(first.preparationId)).toThrow(
    expect.objectContaining({ code: "embedding.preparation-expired" }),
  );
});

test("automatic failed preparation is observable and requires explicit load to retry", async () => {
  let prepares = 0;
  const f = fixture();
  const service = createEmbeddingService({
    settings: DEFAULT_BACKEND_SETTINGS,
    prepareModel: async () => {
      if (++prepares === 1) throw new EmbeddingError("embedding.download-failed");
      return prepared;
    },
    createRuntime: () => ({
      start: async () => {},
      stop: async () => {},
      encodeBatch: async () => [],
      exited: f.end.promise,
    }),
  });
  const first = service.beginModelPreparation();
  await expect(service.waitModelPreparation(first.preparationId)).rejects.toMatchObject({
    code: "embedding.download-failed",
  });
  expect(service.modelPreparation(first.preparationId).status).toMatchObject({
    state: "failed",
    error: "embedding.download-failed",
  });
  expect(() => service.beginModelPreparation()).toThrow(
    expect.objectContaining({ code: "embedding.download-failed" }),
  );
  expect(prepares).toBe(1);
  await service.load();
  const retry = service.beginModelPreparation();
  expect(retry.preparationId).not.toBe(first.preparationId);
  expect(() => service.modelPreparation(first.preparationId)).toThrow(
    expect.objectContaining({ code: "embedding.preparation-expired" }),
  );
  await service.unload();
});

test("retains structured resource failure in model status and preparation errors", async () => {
  const resource = {
    kind: "native",
    file: "native/darwin-arm64/llama-server",
    check: "missing",
  } as const;
  const f = fixture();
  const service = createEmbeddingService({
    settings: DEFAULT_BACKEND_SETTINGS,
    prepareModel: async () => {
      throw new EmbeddingError("embedding.native-resource-invalid", undefined, resource);
    },
    createRuntime: () => ({
      start: async () => {},
      stop: async () => {},
      encodeBatch: async () => [],
      exited: f.end.promise,
    }),
  });
  const preparation = service.beginModelPreparation();

  await expect(service.waitModelPreparation(preparation.preparationId)).rejects.toMatchObject({
    code: "embedding.native-resource-invalid",
    resource,
  });
  expect(service.modelPreparation(preparation.preparationId).status).toMatchObject({
    state: "failed",
    error: "embedding.native-resource-invalid",
    resource,
  });
  expect(() => service.beginModelPreparation()).toThrow(
    expect.objectContaining({
      code: "embedding.native-resource-invalid",
      resource,
    }),
  );
});

test("one inflight request, responsive status, excess admission rejected", async () => {
  const pending = deferred<number[][]>();
  const f = fixture({ encodeBatch: () => pending.promise });
  await f.service.load();
  const request = f.service.embed("query", ["one", "two"]);
  expect(f.service.status().state).toBe("ready");
  await expect(f.service.embed("query", ["two"])).rejects.toMatchObject({ code: "embedding.busy" });
  pending.resolve([
    [1, ...Array<number>(383).fill(0)],
    [1, ...Array<number>(383).fill(0)],
  ]);
  await request;
  await f.service.unload();
});

test("unload during loading cancels startup without stale ready state", async () => {
  const entered = deferred<void>();
  const f = fixture({
    start: (signal) =>
      new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(new EmbeddingError("embedding.failed")), {
          once: true,
        });
        entered.resolve();
      }),
  });
  const load = f.service.load().catch(() => {});
  await entered.promise;
  expect((await f.service.unload()).state).toBe("unloaded");
  await load;
  expect(f.service.status().state).toBe("unloaded");
});

test("native failure recycles owned process before allowing explicit load", async () => {
  const f = fixture({
    encodeBatch: async () => {
      throw new EmbeddingError("embedding.deadline-exceeded");
    },
  });
  await f.service.load();
  await expect(f.service.embed("document", ["first", "second"])).rejects.toMatchObject({
    code: "embedding.deadline-exceeded",
  });
  expect(f.stops()).toBe(1);
  expect(f.service.status()).toMatchObject({
    state: "failed",
    error: "embedding.deadline-exceeded",
  });
});

test("the request deadline cancels the entire batch and recycles its runtime", async () => {
  let activeSignal: AbortSignal | undefined;
  const f = fixture(
    {
      encodeBatch: (_inputs, signal) => {
        activeSignal = signal;
        const { promise, reject } = Promise.withResolvers<number[][]>();
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        return promise;
      },
    },
    { ...DEFAULT_BACKEND_SETTINGS, requestTimeoutMs: 10 },
  );
  await f.service.load();
  await expect(f.service.embed("document", ["first", "second"])).rejects.toMatchObject({
    code: "embedding.deadline-exceeded",
  });
  expect(activeSignal?.aborted).toBe(true);
  expect(f.stops()).toBe(1);
  expect(f.service.status()).toMatchObject({
    state: "failed",
    error: "embedding.deadline-exceeded",
  });
});

test("failed termination retains ownership and blocks a replacement load", async () => {
  const f = fixture({
    stop: async () => {
      throw new EmbeddingError("embedding.deadline-exceeded");
    },
  });
  await f.service.load();
  await expect(f.service.unload()).rejects.toMatchObject({ code: "embedding.deadline-exceeded" });
  await expect(f.service.load()).rejects.toMatchObject({ code: "embedding.busy" });
});

test("unconfigured load fails explicitly and status remains read-only", async () => {
  let calls = 0;
  const service = createEmbeddingService({
    settings: DEFAULT_BACKEND_SETTINGS,
    createRuntime() {
      calls++;
      throw new EmbeddingError("embedding.not-configured");
    },
  });
  expect(service.status().state).toBe("unloaded");
  expect(calls).toBe(0);
  await expect(service.load()).rejects.toMatchObject({ code: "embedding.not-configured" });
  expect(service.status().state).toBe("failed");
  expect((await service.unload()).state).toBe("unloaded");
});

test("a crash cannot admit a replacement while the previous request is settling", async () => {
  const pending = deferred<number[][]>();
  const f = fixture({ encodeBatch: () => pending.promise });
  await f.service.load();
  const request = f.service.embed("query", ["one", "two"]);
  f.end.resolve();
  await Promise.resolve();
  expect(f.service.status().state).toBe("failed");
  await expect(f.service.load()).rejects.toMatchObject({ code: "embedding.busy" });
  pending.resolve([
    [1, ...Array<number>(383).fill(0)],
    [1, ...Array<number>(383).fill(0)],
  ]);
  await expect(request).rejects.toMatchObject({ code: "embedding.not-loaded" });
  await f.service.unload();
});

test("cleanup failure preserves the original error and blocks a replacement", async () => {
  const f = fixture({
    start: async () => {
      throw new EmbeddingError("embedding.resource-invalid");
    },
    stop: async () => {
      throw new EmbeddingError("embedding.deadline-exceeded");
    },
  });
  await expect(f.service.load()).rejects.toMatchObject({
    code: "embedding.resource-invalid",
    cause: expect.any(AggregateError),
  });
  expect(f.service.status()).toMatchObject({
    state: "failed",
    error: "embedding.resource-invalid",
  });
  await expect(f.service.load()).rejects.toMatchObject({ code: "embedding.busy" });
});

test("unload cannot report success while an old request can still return a vector", async () => {
  const pending = deferred<number[][]>();
  const f = fixture({ encodeBatch: () => pending.promise });
  await f.service.load();
  const request = f.service.embed("query", ["first pending", "second pending"]);
  await expect(f.service.unload(Date.now() + 30)).rejects.toMatchObject({
    code: "embedding.deadline-exceeded",
  });
  expect(f.service.status().state).toBe("failed");
  await expect(f.service.load()).rejects.toMatchObject({ code: "embedding.busy" });
  pending.resolve([
    [1, ...Array<number>(383).fill(0)],
    [1, ...Array<number>(383).fill(0)],
  ]);
  await expect(request).rejects.toMatchObject({ code: "embedding.not-loaded" });
  expect((await f.service.unload()).state).toBe("unloaded");
});

test("file preparation shares one task, reports progress, and cancels before native start", async () => {
  const entered = deferred<void>();
  let preparations = 0;
  const service = createEmbeddingService({
    settings: { ...DEFAULT_BACKEND_SETTINGS, startupTimeoutMs: 1 },
    prepareModel: (signal, progress) =>
      new Promise((_, reject) => {
        preparations++;
        progress({ phase: "downloading", downloadedBytes: 5, totalBytes: 10, attempt: 1 });
        signal.addEventListener(
          "abort",
          () => {
            progress({ phase: "downloading", downloadedBytes: 10, totalBytes: 10 });
            reject(signal.reason);
          },
          { once: true },
        );
        entered.resolve();
      }),
    createRuntime: () => {
      throw new Error("cancelled preparation must never start native");
    },
  });
  expect(service.beginLoad().state).toBe("loading");
  await entered.promise;
  expect(service.beginLoad().progress).toMatchObject({ downloadedBytes: 5 });
  await Bun.sleep(10);
  expect(service.status().state).toBe("loading");
  expect(preparations).toBe(1);
  expect((await service.unload()).state).toBe("unloaded");
  expect(service.status().progress).toBeUndefined();
});

test("unload rejects a completed preparation before it can create a native runtime", async () => {
  const entered = deferred<void>();
  const pending = deferred<PreparedEmbeddingResources>();
  const service = createEmbeddingService({
    settings: DEFAULT_BACKEND_SETTINGS,
    prepareModel: async () => {
      entered.resolve();
      return pending.promise;
    },
    createRuntime: () => {
      throw new EmbeddingError("embedding.not-configured");
    },
  });
  const loading = service.load();
  const settled = loading.then(
    () => undefined,
    (error: unknown) => error,
  );
  await entered.promise;
  const unloading = service.unload();
  pending.resolve(prepared);
  await expect(unloading).resolves.toMatchObject({ state: "unloaded" });
  expect(await settled).toMatchObject({ code: "embedding.failed" });
  expect(service.status().state).toBe("unloaded");
});

test("thread setting does not affect encoding identity", async () => {
  const make = (threads: number) =>
    createEmbeddingService({
      settings: DEFAULT_BACKEND_SETTINGS,
      threads,
      createRuntime: () => ({
        start: async () => {},
        stop: async () => {},
        exited: new Promise(() => {}),
        encodeBatch: async (inputs) => inputs.map(() => [1, ...Array<number>(383).fill(0)]),
      }),
    });
  const service = make(2);
  await service.load();
  expect(service.status().encodingId).toBe(make(8).status().encodingId);
  await service.unload();
});

test("reports runtime metal device and delegates multi-input requests to encodeBatch", async () => {
  const batches: Array<{ kind: "query" | "document" | undefined; texts: readonly string[] }> = [];
  const f = fixture({
    async start() {
      return "metal";
    },
    async encodeBatch(texts, _signal, kind) {
      batches.push({ kind, texts });
      return texts.map(() => [1, ...Array<number>(383).fill(0)]);
    },
  });
  const ready = await f.service.load();
  expect(ready.device).toBe("metal");
  expect(f.service.status().device).toBe("metal");
  const result = await f.service.embed("document", ["alpha", "beta", "gamma"]);
  expect(result.vectors).toHaveLength(3);
  expect(batches).toEqual([{ kind: "document", texts: ["alpha", "beta", "gamma"] }]);
  await f.service.unload();
  expect(f.service.status().device).toBe("cpu");
});

test("recoverable input-invalid error preserves ready runtime and child exit resets device to cpu", async () => {
  const f = fixture({
    async start() {
      return "metal";
    },
    async encodeBatch(texts) {
      if (texts[0] === "oversized") throw new EmbeddingError("embedding.input-invalid");
      return texts.map(() => [1, ...Array<number>(383).fill(0)]);
    },
  });
  await f.service.load();
  await expect(f.service.embed("document", ["oversized"])).rejects.toMatchObject({
    code: "embedding.input-invalid",
  });
  expect(f.service.status().state).toBe("ready");
  expect(f.service.status().device).toBe("metal");
  expect(f.stops()).toBe(0);

  // Subsequent normal request succeeds on the same runtime
  expect((await f.service.embed("query", ["ok"])).vectors).toHaveLength(1);

  // Unexpected child exit resets device back to cpu
  f.end.resolve();
  await Promise.resolve();
  await Promise.resolve();
  expect(f.service.status().state).toBe("failed");
  expect(f.service.status().device).toBe("cpu");
});
