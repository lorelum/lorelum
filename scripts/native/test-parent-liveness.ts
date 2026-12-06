import { dlopen, ptr } from "bun:ffi";
import assert from "node:assert/strict";
import { spawn as spawnNode } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import buildConfig from "../../native/embedding/build-config.json";
import {
  developmentEmbeddingArtifactDirectory,
  resolveEmbeddingNativeArtifact,
} from "../../packages/backend/src/runtime/native/embedding/catalog";
import {
  isSameProcess,
  processIdentity,
  type ProcessIdentity,
} from "../../packages/backend/src/runtime/process-identity";
import { createPipeEmbeddingClient } from "../../packages/backend/src/runtime/pipe-embedding-client";

type TestMode = "startup" | "encoding" | "direct-version";

const repositoryRoot = resolve(import.meta.dir, "../..");
const artifact = resolveEmbeddingNativeArtifact(process.platform, process.arch);
if (artifact === undefined)
  throw new Error(
    `native lifecycle tests currently support darwin-arm64, linux-x64, and win32-x64, got ${process.platform}-${process.arch}`,
  );
const releaseExecutable = argument("--executable");
const executable =
  releaseExecutable === undefined
    ? join(developmentEmbeddingArtifactDirectory(artifact), artifact.manifest.executable)
    : resolve(releaseExecutable);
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
const model = resolve(
  argument("--model") ??
    (existsSync(defaultValidationModel) ? defaultValidationModel : cachedUserModel),
);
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
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => timeout.reject(new Error(`${context} timed out after ${milliseconds} ms`)),
    milliseconds,
  );
  try {
    return await Promise.race([promise, timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
}

async function owner(): Promise<void> {
  // Only the disposable owner holds the native stdin writer. Native stdout goes to the
  // observer, so owner death cannot also make a native stdout write fail.
  const child = spawnNode(executable, ["--stdio", "--model", model, "--threads", "4"], {
    stdio: ["pipe", "inherit", "ignore"],
    env: childEnvironment,
  });
  const stdin = child.stdin;
  assert(child.pid !== undefined && stdin !== null, "Failed to spawn lore-model with stdin");
  stdin.on("error", (error) => console.error(error));
  console.error(`child:${child.pid}`);

  // The observer closes this control pipe after writing one frame. Forward the full
  // request, but leave the distinct native stdin pipe open until the OS kills us.
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) chunks.push(chunk);
  if (chunks.length === 0) return;
  const written = Promise.withResolvers<void>();
  stdin.write(Buffer.concat(chunks), (error) => {
    if (error) written.reject(error);
    else written.resolve();
  });
  await written.promise;
  console.error("submitted");
}

const forcedOwnerExitCode = 0x5237;

interface WindowsProcessMonitor {
  isRunning(): boolean;
  exitCode(): number;
  terminate(code: number): void;
  close(): void;
}

function loadWindowsProcessMonitor(): (pid: number) => WindowsProcessMonitor {
  const { symbols } = dlopen("kernel32.dll", {
    OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" },
    WaitForSingleObject: { args: ["ptr", "u32"], returns: "u32" },
    GetExitCodeProcess: { args: ["ptr", "ptr"], returns: "bool" },
    TerminateProcess: { args: ["ptr", "u32"], returns: "bool" },
    CloseHandle: { args: ["ptr"], returns: "bool" },
  });
  return (pid: number) => {
    const rights = 0x00100000 | 0x1000 | 0x0001; // Synchronize, query, terminate.
    const handle = symbols.OpenProcess(rights, 0, pid);
    assert(handle !== null, `Cannot open process ${pid}`);
    return {
      isRunning() {
        const result = symbols.WaitForSingleObject(handle, 0);
        assert(
          result === 0 || result === 258,
          `Cannot query process ${pid}: wait status ${result}`,
        );
        return result === 258;
      },
      exitCode() {
        const bytes = Buffer.alloc(4);
        assert(symbols.GetExitCodeProcess(handle, ptr(bytes)), `Cannot read exit code for ${pid}`);
        return bytes.readUInt32LE();
      },
      terminate(code: number) {
        assert(symbols.TerminateProcess(handle, code), `Cannot terminate process ${pid}`);
      },
      close() {
        symbols.CloseHandle(handle);
      },
    };
  };
}

async function waitForExit(isRunning: () => Promise<boolean>, description: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  /* eslint-disable no-await-in-loop -- Poll the observed process without spinning. */
  while (await isRunning()) {
    assert(Date.now() < deadline, `${description} did not exit within 5000 ms`);
    await Bun.sleep(20);
  }
  /* eslint-enable no-await-in-loop */
}

async function test(mode: TestMode): Promise<void> {
  if (mode === "direct-version") {
    const child = Bun.spawn([executable, "--version"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: childEnvironment,
    });
    try {
      const [stdoutText, stderrText, code] = await withTimeout(
        Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]),
        10_000,
        "direct --version",
      );
      assert.equal(code, 0, `direct --version failed: ${stderrText}`);
      assert(
        stdoutText.includes("lore-model"),
        `direct invocation did not print a version banner: ${JSON.stringify(stdoutText)}`,
      );
      console.log("PASS: direct invocation printed the lore-model version banner");
    } catch (error) {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
          await withTimeout(child.exited, 5_000, "direct --version cleanup");
        } catch (cleanupError) {
          console.error("Direct invocation cleanup also failed:", cleanupError);
        } finally {
          child.unref();
        }
      }
      throw error;
    }
    return;
  }

  if (
    statSync(model).size !== buildConfig.model.bytes ||
    sha256File(model) !== buildConfig.model.sha256
  ) {
    throw new Error("validation model does not match the pinned Q4_0 manifest");
  }

  const monitorWindows = process.platform === "win32" ? loadWindowsProcessMonitor() : undefined;
  const ownerProcess = spawnNode(
    process.execPath,
    [import.meta.path, "--owner", "--model", model, "--executable", executable],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  const ownerInput = ownerProcess.stdin;
  const nativeOutput = ownerProcess.stdout;
  const ownerExited = once(ownerProcess, "exit");
  const nativeOutputEnded = once(nativeOutput, "end");
  // Both events may happen while the harness is still waiting for a handshake.
  void ownerExited.catch(() => undefined);
  void nativeOutputEnded.catch(() => undefined);
  ownerInput.on("error", (error) => console.error(error));

  const spawned = Promise.withResolvers<number>();
  const submitted = Promise.withResolvers<void>();
  const control = createInterface({ input: ownerProcess.stderr });
  const controlEnded = once(control, "close");
  void controlEnded.catch(() => undefined);
  let childPid: number | undefined;
  control.on("line", (line) => {
    const child = /^child:([1-9]\d*)$/.exec(line);
    if (child) {
      childPid = Number(child[1]);
      spawned.resolve(childPid);
    } else if (line === "submitted") {
      submitted.resolve();
    } else {
      console.error(line);
    }
  });
  function ownerState<T>(state: Promise<T>, description: string): Promise<T> {
    return withTimeout(
      Promise.race([
        state,
        ownerExited.then(([code, signal]) => {
          throw new Error(`Owner exited before ${description}: code=${code}, signal=${signal}`);
        }),
      ]),
      30_000,
      description,
    );
  }

  let stdoutBytes = 0;
  nativeOutput.on("data", (chunk: Buffer) => {
    stdoutBytes += chunk.length;
  });
  const requestPipe = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      ownerInput.end(chunk, callback);
    },
  });
  requestPipe.on("error", (error) => console.error(error));
  const client = createPipeEmbeddingClient(requestPipe, nativeOutput);
  let windowsOwner: WindowsProcessMonitor | undefined;
  let windowsNative: WindowsProcessMonitor | undefined;
  let nativeIdentity: ProcessIdentity | undefined;
  const nativeIsRunning = async () =>
    windowsNative?.isRunning() ??
    (nativeIdentity !== undefined && (await isSameProcess(nativeIdentity)));

  try {
    const pid = await ownerState(spawned.promise, "native spawn");
    assert(Number.isSafeInteger(pid), `Invalid native PID ${pid}`);
    assert(ownerProcess.pid !== undefined, "Missing owner PID");
    windowsOwner = monitorWindows?.(ownerProcess.pid);
    windowsNative = monitorWindows?.(pid);
    if (!windowsNative) nativeIdentity = await processIdentity(pid);

    let readyBytes = 0;
    if (mode === "encoding") {
      await client.waitReady(AbortSignal.timeout(30_000));
      readyBytes = stdoutBytes;
      const request = client
        .encodeBatch(
          "document",
          Array<string>(32).fill("hello ".repeat(1_000)),
          AbortSignal.timeout(30_000),
        )
        .then(() => {
          throw new Error("Embedding completed before the owner was killed");
        });
      // No wire-level encode-start event exists. Require a completed native pipe write
      // and no response bytes; do not infer in-flight work from a delay.
      await ownerState(Promise.race([submitted.promise, request]), "native request submission");
    }

    assert(
      windowsNative?.isRunning() ?? (await nativeIsRunning()),
      `Native process ${pid} exited before owner termination`,
    );
    assert.equal(
      stdoutBytes,
      readyBytes,
      `Native sent unexpected output before owner death in ${mode}`,
    );
    if (windowsOwner) {
      assert(windowsOwner.isRunning(), "Owner already exited before forced termination");
      windowsOwner.terminate(forcedOwnerExitCode);
    } else {
      assert(ownerProcess.kill("SIGKILL"), "Could not send SIGKILL to owner");
    }
    const [, signal] = await withTimeout(ownerExited, 5_000, "forced owner exit");
    if (windowsOwner) {
      assert.equal(
        windowsOwner.exitCode(),
        forcedOwnerExitCode,
        "Owner did not exit by TerminateProcess",
      );
    } else {
      assert.equal(signal, "SIGKILL", "Owner did not exit by SIGKILL");
    }

    await waitForExit(nativeIsRunning, `Native process ${pid} after forced owner death`);
    await withTimeout(nativeOutputEnded, 5_000, "independent native stdout EOF");
    // READY may race owner termination during startup. The encode probe must
    // still rule out a completed request before native stdin EOF.
    if (mode === "encoding") {
      assert.equal(stdoutBytes, readyBytes, "Native responded before it observed owner EOF");
    }
    if (windowsNative) assert.equal(windowsNative.exitCode(), 0, "Native EOF exit must be clean");
    console.log(`PASS: native process ${pid} exited after forced parent death during ${mode}`);
  } catch (error) {
    try {
      try {
        if (ownerProcess.exitCode === null && ownerProcess.signalCode === null) {
          ownerProcess.kill("SIGKILL");
        }
        await withTimeout(ownerExited, 5_000, "owner cleanup");
      } finally {
        if (childPid === undefined) {
          await withTimeout(controlEnded, 5_000, "owner control pipe cleanup");
        }
        if (!windowsNative && nativeIdentity === undefined && childPid !== undefined) {
          nativeIdentity = await processIdentity(childPid);
        }
        if (await nativeIsRunning()) {
          if (windowsNative) windowsNative.terminate(1);
          else if (nativeIdentity) process.kill(nativeIdentity.pid, "SIGKILL");
          await waitForExit(nativeIsRunning, "native cleanup");
        }
      }
    } catch (cleanupError) {
      console.error("Lifecycle probe cleanup also failed:", cleanupError);
    }
    throw error;
  } finally {
    windowsNative?.close();
    windowsOwner?.close();
    client.dispose();
    requestPipe.destroy();
    ownerInput.destroy();
    nativeOutput.destroy();
    control.close();
    ownerProcess.stderr.destroy();
    ownerProcess.unref();
  }
}

const mode = argument("--mode") ?? "startup";
if (mode !== "startup" && mode !== "encoding" && mode !== "direct-version") {
  throw new Error(`unsupported --mode ${mode}`);
}

if (process.argv.includes("--owner")) {
  await owner();
} else {
  await test(mode);
}
