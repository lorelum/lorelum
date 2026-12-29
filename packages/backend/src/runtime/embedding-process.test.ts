import { expect, test } from "bun:test";
import { createEmbeddingProcess, nativeExitLogRecord } from "./embedding-process";

test("stop settles runtime.exited even when never started", async () => {
  const runtime = createEmbeddingProcess({
    modelPath: "model",
    executable: "native",
    buildIdentity: "build",
  });
  await runtime.stop(Date.now() + 100);
  let exited = false;
  void runtime.exited.then(() => {
    exited = true;
  });
  await Promise.resolve();
  expect(exited).toBe(true);
});

test("forwards LORE_EMBED_DEVICE=cuda as --device cuda to the native sidecar", async () => {
  const prev = process.env.LORE_EMBED_DEVICE;
  process.env.LORE_EMBED_DEVICE = "cuda";
  let capturedArgs: readonly string[] = [];
  try {
    const runtime = createEmbeddingProcess(
      {
        modelPath: "/models/granite.gguf",
        executable: "/bin/lore-model",
        buildIdentity: "build-cuda",
      },
      {
        spawnProcess(_exe, args) {
          capturedArgs = args;
          throw new Error("stop-after-capture");
        },
      },
    );
    await expect(runtime.start(new AbortController().signal, Date.now() + 1000)).rejects.toThrow(
      "stop-after-capture",
    );
    expect(capturedArgs).toEqual([
      "--stdio",
      "--model",
      "/models/granite.gguf",
      "--threads",
      "4",
      "--device",
      "cuda",
    ]);
  } finally {
    if (prev === undefined) delete process.env.LORE_EMBED_DEVICE;
    else process.env.LORE_EMBED_DEVICE = prev;
  }
});

test("records a clean zero-output exit before readiness as a failed native run", () => {
  expect(
    nativeExitLogRecord({
      nativeRunId: "native-run-1",
      preparationId: "preparation-1",
      buildIdentity: "build-1",
      readiness: "pending",
      stopped: false,
      exitCode: 0,
      signal: null,
      stdoutBytes: 0,
      stderrBytes: 0,
    }),
  ).toMatchObject({
    event: "native.exited-before-ready",
    readiness: "failed",
    exitCode: 0,
    stdoutBytes: 0,
    stderrBytes: 0,
    code: "embedding.failed",
  });
});

test("keeps a post-readiness signal exit distinct from an initial probe failure", () => {
  expect(
    nativeExitLogRecord({
      nativeRunId: "native-run-2",
      readiness: "ready",
      stopped: false,
      exitCode: null,
      signal: "SIGTERM",
      stdoutBytes: 12,
      stderrBytes: 4,
    }),
  ).toMatchObject({
    event: "native.exited-after-ready",
    readiness: "ready",
    signal: "SIGTERM",
    stdoutBytes: 12,
    stderrBytes: 4,
  });
});
