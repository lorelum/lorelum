/* eslint-disable no-await-in-loop -- Each thread count owns one native process and sequential requests. */
import assert from "node:assert/strict";
import { spawn as spawnNode } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { join, resolve } from "node:path";
import { waitForSettlement } from "../src/lifecycle/deadline";
import { createPipeEmbeddingClient } from "../src/runtime/pipe-embedding-client";
import {
  developmentEmbeddingArtifactDirectory,
  resolveEmbeddingNativeArtifact,
} from "../src/runtime/native/embedding/catalog";
import { assertUnitVector, modelPathFromArgs } from "./support/native";

// Accept an unpacked release executable too: this check must exercise the bytes being shipped.
const model = modelPathFromArgs();
const artifact = resolveEmbeddingNativeArtifact(process.platform, process.arch);
assert(artifact, "Unsupported native target");
const executable = process.argv[3]
  ? resolve(process.argv[3])
  : join(developmentEmbeddingArtifactDirectory(artifact), artifact.manifest.executable);
const sha256 = createHash("sha256")
  .update(new Uint8Array(await Bun.file(executable).arrayBuffer()))
  .digest("hex");
const inputs = [
  ["hello"],
  ["保留已确认的决定并继续任务"],
  ["continue engineering with current decisions", "保留已确认的决定并继续任务"],
  ["engineering knowledge retrieval ".repeat(64), "工程知识检索与实现验证。".repeat(64)],
];

for (const threads of [2, 4, 8]) {
  const checkNpuIdle = threads === 4 && process.argv.includes("--check-npu-idle");
  const child = spawnNode(
    executable,
    [
      "--stdio",
      "--model",
      model,
      "--threads",
      String(threads),
      "--device",
      "auto",
      ...(checkNpuIdle ? ["--idle-sleep-s", "1"] : []),
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  assert(child.stdin && child.stdout && child.stderr, "Expected stdio pipes for lore-model");
  let stderr = "";
  const closed = Promise.withResolvers<void>();
  child.once("close", () => closed.resolve());
  child.on("error", (error) => {
    stderr += `${error.message}\n`;
  });
  // A concurrent sidecar exit can emit a stream error as well as failing the request.
  child.stdin.on("error", (error) => {
    stderr += `${error.message}\n`;
  });
  child.stderr.on("data", (chunk: Buffer | string) => {
    stderr += String(chunk);
  });
  const client = createPipeEmbeddingClient(child.stdin, child.stdout);
  let evidence: { device: string; requests: number } | undefined;
  let inferenceError: unknown;
  try {
    await once(child, "spawn");
    const ready = await client.waitReady(AbortSignal.timeout(30_000));
    if (checkNpuIdle) {
      assert(await client.prepareNpu!(AbortSignal.timeout(120_000)), "Intel NPU must be available");
      // Wait for the native idle notification, without sending an encode that would wake it.
      const signal = AbortSignal.timeout(10_000);
      while (client.npuReady) await once(child.stdout, "data", { signal });
      assert(await client.prepareNpu!(AbortSignal.timeout(120_000)), "NPU did not wake after idle");
    }
    let requests = 0;
    for (let repeat = 0; repeat < 5; repeat++) {
      for (const input of inputs) {
        const vectors = await client.encodeBatch("document", input, AbortSignal.timeout(30_000));
        assert.equal(vectors.length, input.length);
        for (const vector of vectors) assertUnitVector(vector);
        requests++;
      }
    }
    assert.equal(child.exitCode, null, "Native must remain alive after inference");
    assert.equal(child.signalCode, null, "Native must not be signaled during inference");
    evidence = { device: ready.device, requests };
  } catch (error) {
    inferenceError = error;
  }
  try {
    client.dispose();
    child.stdin.destroy();
    if (!(await waitForSettlement(closed.promise, Date.now() + 1_000))) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      if (!(await waitForSettlement(closed.promise, Date.now() + 5_000))) {
        throw new Error(`Native inference child ${child.pid} did not close after forced cleanup`);
      }
    }
  } catch (cleanupError) {
    if (evidence !== undefined) throw cleanupError;
    console.error("Native inference cleanup also failed:", cleanupError);
  } finally {
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();
  }
  if (evidence === undefined) {
    console.error(stderr);
    throw inferenceError;
  }
  console.log(
    JSON.stringify({
      scenario: "native-inference",
      ...evidence,
      threads,
      sha256,
      status: "passed",
    }),
  );
}
