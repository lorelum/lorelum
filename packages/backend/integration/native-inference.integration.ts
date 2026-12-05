/* eslint-disable no-await-in-loop -- Each thread count owns one native process and sequential requests. */
import assert from "node:assert/strict";
import { spawn as spawnNode } from "node:child_process";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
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
  const child = spawnNode(
    executable,
    ["--stdio", "--model", model, "--threads", String(threads), "--device", "auto"],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  assert(child.stdin && child.stdout && child.stderr, "Expected stdio pipes for lore-model");
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer | string) => {
    stderr += String(chunk);
  });
  const client = createPipeEmbeddingClient(child.stdin, child.stdout);
  let failed = false;
  try {
    const ready = await client.waitReady(AbortSignal.timeout(30_000));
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
    console.log(
      JSON.stringify({
        scenario: "native-inference",
        device: ready.device,
        threads,
        requests,
        sha256,
        status: "passed",
      }),
    );
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    client.dispose();
    child.stdin.destroy();
    await new Promise<void>((resolveExit) => {
      if (child.exitCode !== null || child.signalCode !== null) resolveExit();
      else child.once("close", () => resolveExit());
    });
    if (failed) console.error(stderr);
  }
}
