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
function fixture(
  overrides: Partial<EmbeddingRuntime> = {},
  settings = DEFAULT_BACKEND_SETTINGS,
  serviceOptions: { readonly maxQueuedRequests?: number } = {},
) {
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
    ...serviceOptions,
  });
  return { service, encoded, end, starts: () => starts, stops: () => stops };
}

test.each(["pipe", "exit", "device"])("hybrid failure, first signal: %s", async (first) => {
  const exit = deferred<void>();
  let starts = 0;
  const service = createEmbeddingService({
    settings: DEFAULT_BACKEND_SETTINGS,
    intelNpuInstalled: true,
    createRuntime: () => ({
      npuReady: true,
      exited: ++starts === 1 ? exit.promise : deferred<void>().promise,
      async start() {},
      async stop() {
        exit.resolve();
      },
      async encodeBatch(inputs, _, kind) {
        if (kind !== "hybrid") return inputs.map(() => [1, 0]);
        if (first === "exit") {
          exit.resolve();
          await exit.promise;
        }
        throw new EmbeddingError(first === "device" ? "embedding.npu-failed" : "embedding.failed");
      },
    }),
  });
  await service.load();
  const [batch, query] = await Promise.allSettled([
    service.npu!.embed(["doc"]),
    service.embedQuery(["queued"]),
  ]);
  expect(batch).toMatchObject({ status: "rejected", reason: { code: "embedding.npu-failed" } });
  if (first === "device")
    expect(query).toMatchObject({ status: "fulfilled", value: { vectors: [[1, 0]] } });
  else
    expect(query).toMatchObject({ status: "rejected", reason: { code: "embedding.not-loaded" } });
  const { preparationId } = service.beginModelPreparation();
  await service.waitModelPreparation(preparationId);
  expect(starts).toBe(first === "device" ? 1 : 2);
  expect(service.npu!.available()).toBe(false);
  expect((await service.embed("document", ["item"])).vectors).toEqual([[1, 0]]);
  await service.unload();
});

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
    file: "native/darwin-arm64/lore-model",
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

test("concurrent queries serialize through one native slot while status stays responsive", async () => {
  const gates = [deferred<number[][]>(), deferred<number[][]>(), deferred<number[][]>()];
  const calls: string[] = [];
  let active = 0;
  let maxActive = 0;
  const f = fixture({
    async encodeBatch(inputs) {
      const idx = calls.length;
      calls.push(inputs[0]!);
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        return await gates[idx]!.promise;
      } finally {
        active--;
      }
    },
  });
  await f.service.load();
  const r1 = f.service.embed("query", ["first"]);
  const r2 = f.service.embed("query", ["second"]);
  const r3 = f.service.embed("query", ["third"]);
  expect(f.service.status().state).toBe("ready");
  expect(calls).toEqual(["first"]);

  const vec = (seed: number) => [seed, ...Array<number>(383).fill(0)];
  gates[0]!.resolve([vec(1)]);
  expect((await r1).vectors).toEqual([vec(1)]);
  expect(calls).toEqual(["first", "second"]);

  gates[1]!.resolve([vec(2)]);
  expect((await r2).vectors).toEqual([vec(2)]);
  expect(calls).toEqual(["first", "second", "third"]);

  gates[2]!.resolve([vec(3)]);
  expect((await r3).vectors).toEqual([vec(3)]);
  expect(maxActive).toBe(1);
  await f.service.unload();
});

test("foreground queries preempt queued document batches while preserving FIFO within each class", async () => {
  const firstGate = deferred<number[][]>();
  const order: string[] = [];
  const f = fixture({
    async encodeBatch(inputs, _signal, kind) {
      order.push(`${kind}:${inputs[0]}`);
      if (order.length === 1) return firstGate.promise;
      return inputs.map(() => [1, ...Array<number>(383).fill(0)]);
    },
  });
  await f.service.load();

  const doc1 = f.service.embed("document", ["doc-1"]);
  const doc2 = f.service.embed("document", ["doc-2"]);
  const doc3 = f.service.embed("document", ["doc-3"]);
  const q1 = f.service.embed("query", ["q-1"]);
  const q2 = f.service.embed("query", ["q-2"]);

  firstGate.resolve([[1, ...Array<number>(383).fill(0)]]);
  await Promise.all([doc1, doc2, doc3, q1, q2]);
  expect(order).toEqual([
    "document:doc-1",
    "query:q-1",
    "query:q-2",
    "document:doc-2",
    "document:doc-3",
  ]);
  await f.service.unload();
});

test("excess admission beyond queue limit rejects with embedding.busy without disrupting active work", async () => {
  const gate = deferred<number[][]>();
  let callCount = 0;
  const f = fixture(
    {
      async encodeBatch(inputs) {
        callCount++;
        if (callCount === 1) return gate.promise;
        return inputs.map(() => [1, ...Array<number>(383).fill(0)]);
      },
    },
    DEFAULT_BACKEND_SETTINGS,
    { maxQueuedRequests: 2 },
  );
  await f.service.load();

  const inflight = f.service.embed("query", ["active"]);
  const queued1 = f.service.embed("query", ["queued-1"]);
  const queued2 = f.service.embed("query", ["queued-2"]);
  await expect(f.service.embed("query", ["overflow"])).rejects.toMatchObject({
    code: "embedding.busy",
  });

  gate.resolve([[1, ...Array<number>(383).fill(0)]]);
  const results = await Promise.all([inflight, queued1, queued2]);
  expect(results).toHaveLength(3);
  expect(callCount).toBe(3);
  await f.service.unload();
});

test("queue wait timeout and caller cancellation evict waiters without recycling the healthy runtime", async () => {
  const gate = deferred<number[][]>();
  const dispatched: string[] = [];
  const f = fixture(
    {
      async encodeBatch(inputs) {
        dispatched.push(inputs[0]!);
        if (dispatched.length === 1) return gate.promise;
        return inputs.map(() => [1, ...Array<number>(383).fill(0)]);
      },
    },
    { ...DEFAULT_BACKEND_SETTINGS, requestTimeoutMs: 40 },
  );
  await f.service.load();

  // Hold the slot with a multi-doc batch that gets a larger budget (2 * 1500ms = 3000ms)
  const docBatch = f.service.embed("document", ["hold-1", "hold-2"]);
  const abortController = new AbortController();
  const cancelledQuery = f.service.embed("query", ["cancelled"], {
    signal: abortController.signal,
  });
  const timedOutQuery = f.service.embed("query", ["timed-out"]);

  abortController.abort(new Error("client disconnected"));
  await expect(cancelledQuery).rejects.toMatchObject({ code: "embedding.deadline-exceeded" });
  await expect(timedOutQuery).rejects.toMatchObject({ code: "embedding.deadline-exceeded" });

  // Wait timeout/cancel must NOT recycle the runtime or flip state to failed
  expect(f.service.status().state).toBe("ready");
  expect(f.stops()).toBe(0);

  // Release the held batch; evicted waiters must never be dispatched
  gate.resolve([
    [1, ...Array<number>(383).fill(0)],
    [1, ...Array<number>(383).fill(0)],
  ]);
  await docBatch;
  expect(dispatched).toEqual(["hold-1"]);

  // Healthy runtime continues serving new requests
  expect((await f.service.embed("query", ["after"])).vectors).toHaveLength(1);
  expect(dispatched).toEqual(["hold-1", "after"]);
  await f.service.unload();
});

test("unload drains queued waiters immediately with embedding.busy and waits only for the active call", async () => {
  const gate = deferred<number[][]>();
  const dispatched: string[] = [];
  const f = fixture({
    async encodeBatch(inputs) {
      dispatched.push(inputs[0]!);
      return gate.promise;
    },
  });
  await f.service.load();

  const active = f.service.embed("query", ["active"]);
  const queued = f.service.embed("query", ["queued"]);
  const unloading = f.service.unload();

  await expect(queued).rejects.toMatchObject({ code: "embedding.busy" });
  gate.resolve([[1, ...Array<number>(383).fill(0)]]);
  await active;
  expect((await unloading).state).toBe("unloaded");
  expect(dispatched).toEqual(["active"]);
});

test("fatal recovery and unexpected exit drain queued waiters with embedding.not-loaded", async () => {
  const gate = deferred<number[][]>();
  const dispatched: string[] = [];
  const f = fixture({
    async encodeBatch(inputs) {
      dispatched.push(inputs[0]!);
      return gate.promise;
    },
  });
  await f.service.load();

  const active = f.service.embed("query", ["active"]);
  const queued = f.service.embed("query", ["queued"]);
  f.end.resolve();
  await expect(queued).rejects.toMatchObject({ code: "embedding.not-loaded" });

  gate.resolve([[1, ...Array<number>(383).fill(0)]]);
  await expect(active).rejects.toMatchObject({ code: "embedding.not-loaded" });
  expect(dispatched).toEqual(["active"]);
  await f.service.unload();
});

test("recoverable input error on active request lets queued request succeed on the same runtime", async () => {
  const gate = deferred<void>();
  const f = fixture({
    async encodeBatch(inputs) {
      if (inputs[0] === "oversized") {
        await gate.promise;
        throw new EmbeddingError("embedding.input-too-long");
      }
      return inputs.map(() => [1, ...Array<number>(383).fill(0)]);
    },
  });
  await f.service.load();

  const bad = f.service.embed("document", ["oversized"]);
  const good = f.service.embed("query", ["healthy"]);
  gate.resolve();

  await expect(bad).rejects.toMatchObject({ code: "embedding.input-too-long" });
  expect((await good).vectors).toHaveLength(1);
  expect(f.service.status().state).toBe("ready");
  expect(f.stops()).toBe(0);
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
  const batches: Array<{
    kind: Parameters<EmbeddingRuntime["encodeBatch"]>[2];
    texts: readonly string[];
  }> = [];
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
