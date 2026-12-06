import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { createEmbeddingProcess, type EmbeddingProcessDeps } from "./embedding-process";
import { EmbeddingError } from "../modules/embedding/errors";

/**
 * The launcher's child spawn is injected, so the startup contract can be observed
 * without a native build, a real model file, or global module mocks.
 */
interface CapturedSpawn {
  readonly executable: string;
  readonly args: readonly string[];
  readonly options: SpawnOptions;
}

const capturedSpawns: CapturedSpawn[] = [];

const prepared = {
  modelPath: "stub-model",
  executable: "stub-lore-model",
  buildIdentity: "test-build-identity",
  threads: 1,
};

let onFakeChild: ((child: FakeNativeChild) => void) | undefined;

class FakeNativeChild extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  // A live pid keeps the real process-identity check on the launcher's path.
  readonly pid = process.pid;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;

  constructor() {
    super();
    queueMicrotask(() => this.emit("spawn"));
    onFakeChild?.(this);
  }

  kill(): boolean {
    this.exitCode = 0;
    this.stdout.end();
    queueMicrotask(() => this.emit("close", 0, null));
    return true;
  }
}

function deps(): EmbeddingProcessDeps {
  return {
    spawnProcess: (executable, args, options) => {
      capturedSpawns.push({ executable, args, options });
      return new FakeNativeChild() as unknown as ChildProcess;
    },
  };
}

test("daemon-owned spawn launches lore-model in --stdio mode and enforces startup deadline", async () => {
  capturedSpawns.length = 0;
  onFakeChild = () => {};
  const runtime = createEmbeddingProcess(prepared, undefined, deps());
  try {
    await expect(
      runtime.start(new AbortController().signal, Date.now() + 250),
    ).rejects.toMatchObject({ code: "embedding.deadline-exceeded" });
    expect(capturedSpawns.length).toBe(1);
    expect(capturedSpawns[0]?.args).toEqual([
      "--stdio",
      "--model",
      "stub-model",
      "--threads",
      "1",
      "--device",
      expect.stringMatching(/^(auto|cpu|metal)$/),
    ]);
  } finally {
    await runtime.stop(Date.now() + 1_000);
  }
});

test("a native runtime that exits before OP_READY fails cleanly with embedding.failed", async () => {
  capturedSpawns.length = 0;
  onFakeChild = (child) => {
    child.exitCode = 1;
    child.stdout.end();
    queueMicrotask(() => child.emit("close", 1, null));
  };
  const runtime = createEmbeddingProcess(prepared, undefined, deps());
  await expect(
    runtime.start(new AbortController().signal, Date.now() + 5_000),
  ).rejects.toMatchObject({ code: "embedding.failed" });
  expect(capturedSpawns.length).toBe(1);
  await runtime.stop(Date.now() + 1_000);
});

test("a successful readiness handshake allows encoding until its owned process is stopped", async () => {
  capturedSpawns.length = 0;
  onFakeChild = () => {};
  const vector = [1, ...Array<number>(383).fill(0)];
  let disposed = false;
  const runtime = createEmbeddingProcess(prepared, undefined, {
    ...deps(),
    createPipeClient: () => ({
      waitReady: async () => ({ device: "cpu", dimensions: 384, maxContext: 32768 }),
      encode: async () => vector,
      encodeBatch: async (_kind, inputs) => inputs.map(() => vector),
      dispose: () => {
        disposed = true;
      },
    }),
  });
  try {
    await expect(runtime.start(new AbortController().signal, Date.now() + 1_000)).resolves.toBe(
      "cpu",
    );
    await expect(
      runtime.encodeBatch(["query", "document"], new AbortController().signal, "document"),
    ).resolves.toEqual([vector, vector]);
  } finally {
    await runtime.stop(Date.now() + 1_000);
  }
  expect(disposed).toBe(true);
  await expect(
    runtime.encodeBatch(["query"], new AbortController().signal, "query"),
  ).rejects.toMatchObject({
    code: "embedding.not-loaded",
  });
});

test("propagates pipe client readiness error cleanly", async () => {
  capturedSpawns.length = 0;
  onFakeChild = () => {};
  const runtime = createEmbeddingProcess(prepared, undefined, {
    ...deps(),
    createPipeClient: () => ({
      waitReady: async () => {
        throw new EmbeddingError("embedding.failed");
      },
      encode: async () => [],
      encodeBatch: async () => [],
      dispose: () => {},
    }),
  });
  await expect(
    runtime.start(new AbortController().signal, Date.now() + 1_000),
  ).rejects.toMatchObject({ code: "embedding.failed" });
  await runtime.stop(Date.now() + 1_000);
});
