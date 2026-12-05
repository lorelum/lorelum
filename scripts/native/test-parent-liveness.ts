import buildConfig from "../../native/embedding/build-config.json";
import {
  developmentEmbeddingArtifactDirectory,
  resolveEmbeddingNativeArtifact,
} from "../../packages/backend/src/runtime/native/embedding/catalog";
import { createPipeEmbeddingClient } from "../../packages/backend/src/runtime/pipe-embedding-client";
/* eslint-disable no-await-in-loop -- Lifecycle states and process exits must be observed sequentially. */
import { spawn as spawnNode } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

type TestMode = "startup" | "encoding" | "direct-version";

const repositoryRoot = resolve(import.meta.dir, "../..");
const artifact = resolveEmbeddingNativeArtifact(process.platform, process.arch);
if (artifact === undefined)
  throw new Error(
    `native lifecycle tests currently support darwin-arm64, linux-x64, and win32-x64, got ${process.platform}-${process.arch}`,
  );
const executableName = artifact.manifest.executable;
const executable = join(developmentEmbeddingArtifactDirectory(artifact), executableName);
const defaultValidationModel = join(
  repositoryRoot,
  ".cache/embedding-validation",
  buildConfig.model.fileName,
);
const cachedUserModel = join(
  homedir(),
  ".lorelum",
  "models",
  buildConfig.model.sha256,
  "model.gguf",
);
const model =
  argument("--model") ??
  (existsSync(defaultValidationModel) ? defaultValidationModel : cachedUserModel);
/** Minimal child environment: no shell PATH on POSIX, only the system root on Windows. */
const childEnvironment =
  process.platform === "win32"
    ? { SystemRoot: process.env.SystemRoot ?? "C:\\Windows" }
    : { PATH: "/usr/bin:/bin" };

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function withTimeout<T>(
  promise: Promise<T>,
  milliseconds: number,
  context: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${context} timed out after ${milliseconds} ms`)),
          milliseconds,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function owner(mode: TestMode): Promise<never> {
  const child = spawnNode(executable, ["--stdio", "--model", model, "--threads", "4"], {
    stdio: ["pipe", "pipe", "ignore"],
    env: childEnvironment,
  });
  if (child.pid === undefined || child.stdin === null || child.stdout === null) {
    throw new Error("failed to spawn lore-model with stdio pipes");
  }
  console.log(`child:${child.pid}`);
  try {
    if (mode === "startup") {
      await new Promise(() => undefined);
    }
    const client = createPipeEmbeddingClient(child.stdin, child.stdout);
    await client.waitReady(AbortSignal.timeout(15_000));
    const longDoc = "hello ".repeat(1_000);
    const request = client.encodeBatch(
      "document",
      Array<string>(32).fill(longDoc),
      AbortSignal.timeout(30_000),
    );
    await Bun.sleep(5);
    console.log("encoding");
    await request;
    throw new Error("embedding completed before the owner was killed");
  } finally {
    child.kill("SIGKILL");
  }
}

async function waitForOwnerState(
  stream: ReadableStream<Uint8Array>,
  mode: TestMode,
): Promise<number> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  let childPid: number | undefined;
  const readState = async (): Promise<number> => {
    while (true) {
      const result = await reader.read();
      if (result.done) {
        break;
      }
      if (result.value) {
        buffered += decoder.decode(result.value, { stream: true });
        const lines = buffered.split("\n");
        buffered = lines.pop() ?? "";
        for (const line of lines) {
          if (line.startsWith("child:")) {
            childPid = Number(line.slice("child:".length));
            if (mode === "startup") {
              return childPid;
            }
          }
          if (line === "encoding" && childPid !== undefined) {
            return childPid;
          }
        }
      }
    }
    throw new Error(`owner exited before requested state; output=${JSON.stringify(buffered)}`);
  };
  return await withTimeout(readState(), 20_000, `owner state (${buffered})`);
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function test(mode: TestMode): Promise<void> {
  if (mode === "direct-version") {
    const child = Bun.spawn([executable, "--version"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: childEnvironment,
    });
    const [stdoutText] = await withTimeout(
      Promise.all([
        new Response(child.stdout as ReadableStream).text(),
        new Response(child.stderr as ReadableStream).text(),
      ]),
      10_000,
      "direct --version",
    );
    const code = await withTimeout(child.exited, 10_000, "direct --version exit");
    if (code !== 0) {
      throw new Error(`direct --version exited with ${code}`);
    }
    if (!stdoutText.includes("lore-model")) {
      throw new Error(
        `direct invocation exited without a lore-model version banner: ${JSON.stringify(stdoutText)}`,
      );
    }
    console.log("PASS: direct invocation printed the lore-model version banner");
    return;
  }

  if (
    statSync(model).size !== buildConfig.model.bytes ||
    sha256File(model) !== buildConfig.model.sha256
  ) {
    throw new Error("validation model does not match the pinned Q4_0 manifest");
  }

  const ownerProcess = Bun.spawn([process.execPath, import.meta.path, "--owner", "--mode", mode], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
    env: process.env,
  });
  const stdout = ownerProcess.stdout;
  if (!(stdout instanceof ReadableStream)) {
    throw new Error("owner stdout pipe is unavailable");
  }

  let childPid: number | undefined;
  try {
    childPid = await waitForOwnerState(stdout, mode);
    if (!Number.isSafeInteger(childPid) || childPid <= 0) {
      throw new Error(`invalid native pid from owner: ${childPid}`);
    }

    if (mode === "encoding") {
      await Bun.sleep(10);
    }

    ownerProcess.kill("SIGKILL");
    await ownerProcess.exited;

    const deadline = Date.now() + 5_000;
    while (processExists(childPid) && Date.now() < deadline) {
      await Bun.sleep(20);
    }
    if (processExists(childPid)) {
      throw new Error(`native process ${childPid} survived parent SIGKILL in ${mode} mode`);
    }

    console.log(`PASS: native process ${childPid} exited after parent SIGKILL during ${mode}`);
  } finally {
    ownerProcess.kill("SIGKILL");
    if (childPid !== undefined && processExists(childPid)) {
      process.kill(childPid, "SIGKILL");
    }
  }
}

const mode = argument("--mode") ?? "startup";
if (mode !== "startup" && mode !== "encoding" && mode !== "direct-version") {
  throw new Error(`unsupported --mode ${mode}`);
}

if (process.argv.includes("--owner")) {
  await owner(mode);
} else {
  await test(mode);
}
