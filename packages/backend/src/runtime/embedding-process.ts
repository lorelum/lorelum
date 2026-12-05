import { waitForSettlement } from "../lifecycle/deadline";
import { createTimeoutSignal } from "../lifecycle/timeout";
import { llamaArguments } from "./llama-options";
/* eslint-disable no-await-in-loop -- Child startup and shutdown polling are sequential and bounded. */
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { noopEmitter, type LogEmitter, type LogEventInput } from "@lorelum/log";
import { platformEnvironment } from "../config/launch";
import { DEFAULT_EMBEDDING_SETTINGS, type EmbeddingConfig } from "../config/embedding";
import { EmbeddingError } from "../modules/embedding/errors";
import type { EmbeddingRuntime, ModelDevice } from "../modules/embedding/model";
import { processIdentity, type ProcessIdentity } from "./process-identity";
import { createLlamaClient } from "./llama-client";
import { createPipeEmbeddingClient, type PipeEmbeddingClient } from "./pipe-embedding-client";
import { resolveEmbeddingResources, type EmbeddingResources } from "./embedding-resources";

const MAX_BIND_ATTEMPTS = 3;
const STARTUP_PROBE_TIMEOUT_MS = 500;
const STARTUP_POLL_MS = 25;
const FORCE_KILL_WAIT_MS = 100;

/** Collaboration seams for tests; production callers use the defaults. */
export interface EmbeddingProcessDeps {
  resolveResources?(modelPath: string, signal: AbortSignal): Promise<EmbeddingResources>;
  spawnProcess?(
    executable: string,
    args: readonly string[],
    options: Parameters<typeof spawn>[2],
  ): ReturnType<typeof spawn>;
}

export interface EmbeddingProcessDiagnosticOptions {
  readonly diagnostics?: LogEmitter;
  /** A preparation is a shared resource identity, not a trace owner. */
  readonly preparationId?: string;
}

export function nativeExitLogRecord(input: {
  readonly nativeRunId: string;
  readonly preparationId?: string;
  readonly buildIdentity?: string;
  readonly readiness: "pending" | "ready" | "failed";
  readonly stopped: boolean;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly stdoutBytes: number;
  readonly stderrBytes: number;
}): LogEventInput {
  return {
    time: new Date().toISOString(),
    level: input.stopped ? "info" : input.readiness === "ready" ? "warn" : "error",
    component: "backend",
    event: input.stopped
      ? "native.stopped"
      : input.readiness === "ready"
        ? "native.exited-after-ready"
        : "native.exited-before-ready",
    nativeRunId: input.nativeRunId,
    ...(input.preparationId === undefined ? {} : { preparationId: input.preparationId }),
    ...(input.buildIdentity === undefined ? {} : { buildIdentity: input.buildIdentity }),
    readiness: input.stopped ? input.readiness : input.readiness === "ready" ? "ready" : "failed",
    ...(input.exitCode === null ? {} : { exitCode: input.exitCode }),
    ...(input.signal === null ? {} : { signal: input.signal }),
    stdoutBytes: input.stdoutBytes,
    stderrBytes: input.stderrBytes,
    ...(input.stopped ? {} : { code: "embedding.failed" }),
  };
}

export interface EmbeddingProcessOptions
  extends EmbeddingProcessDeps, EmbeddingProcessDiagnosticOptions {}

interface ActiveClient {
  encode(text: string, signal: AbortSignal): Promise<number[]>;
  encodeBatch(
    kind: "query" | "document",
    inputs: readonly string[],
    signal: AbortSignal,
  ): Promise<number[][]>;
  dispose?: () => void;
}

function pipeArguments(
  modelPath: string,
  options: { threads?: number | undefined } = {},
): string[] {
  const threads = String(options.threads ?? DEFAULT_EMBEDDING_SETTINGS.threads);
  const envDevice = process.env.LORE_EMBED_DEVICE;
  const device = envDevice === "cpu" || envDevice === "metal" ? envDevice : "auto";
  return ["--stdio", "--model", modelPath, "--threads", threads, "--device", device];
}

/** This object owns a single lifetime, including failed startup and bounded bind retries. */
export function createEmbeddingProcess(
  config: Pick<EmbeddingConfig, "modelPath" | "threads"> | undefined,
  recordProcess?: (
    identity: (ProcessIdentity & { nativeBuild: string }) | undefined,
  ) => Promise<void>,
  options: EmbeddingProcessOptions = {},
): EmbeddingRuntime {
  const resolveResources = options.resolveResources ?? resolveEmbeddingResources;
  const spawnProcess = options.spawnProcess ?? spawn;
  const diagnostics = options.diagnostics ?? noopEmitter;
  let child: ReturnType<typeof spawn> | undefined;
  let completion: Promise<void> | undefined;
  let startTask: Promise<ModelDevice> | undefined;
  let stopTask: Promise<void> | undefined;
  let client: ActiveClient | undefined;
  let resources: EmbeddingResources | undefined;
  const lifetime = new AbortController();
  let resolveExit!: () => void;
  const exited = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });

  function start(signal: AbortSignal, deadline: number): Promise<ModelDevice> {
    if (startTask) return startTask;
    const timeout = createTimeoutSignal(Math.max(1, deadline - Date.now()));
    const combined = AbortSignal.any([signal, lifetime.signal, timeout.signal]);
    startTask = launch(combined, deadline)
      .catch((error: unknown) => {
        if (combined.aborted)
          throw new EmbeddingError(
            signal.aborted || lifetime.signal.aborted
              ? "embedding.busy"
              : "embedding.deadline-exceeded",
          );
        throw error;
      })
      .finally(() => timeout.dispose());
    return startTask;
  }

  async function launchPipe(
    signal: AbortSignal,
    activeResources: EmbeddingResources,
  ): Promise<ModelDevice> {
    const modelPath = config!.modelPath!;
    await activeResources.assertUnchanged();
    signal.throwIfAborted();
    const nativeRunId = randomUUID();
    let readiness: "pending" | "ready" | "failed" = "pending";
    let stdoutBytes = 0;
    let stderrBytes = 0;

    const owned = spawnProcess(activeResources.executable, pipeArguments(modelPath, config), {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...platformEnvironment() },
      windowsHide: true,
    });
    child = owned;
    let pipeClient: PipeEmbeddingClient | undefined;

    completion = new Promise<void>((resolve) => {
      owned.once("close", (exitCode, exitSignal) => {
        pipeClient?.dispose();
        diagnostics.emit(
          nativeExitLogRecord({
            nativeRunId,
            ...(options.preparationId === undefined
              ? {}
              : { preparationId: options.preparationId }),
            buildIdentity: activeResources.buildIdentity,
            readiness,
            stopped: lifetime.signal.aborted,
            exitCode,
            signal: exitSignal,
            stdoutBytes,
            stderrBytes,
          }),
        );
        if (client) resolveExit();
        resolve();
      });
    });

    if (!owned.stdin || !owned.stdout) throw new EmbeddingError("embedding.failed");
    owned.stdout.on("data", (chunk: Buffer | string) => {
      stdoutBytes += Buffer.byteLength(chunk);
    });
    owned.stderr?.on("data", (chunk: Buffer | string) => {
      stderrBytes += Buffer.byteLength(chunk);
    });
    owned.stdin.on("error", () => {});

    // Attach binary pipe client synchronously before awaiting spawn so OP_READY bytes are never missed.
    pipeClient = createPipeEmbeddingClient(owned.stdin, owned.stdout);

    await new Promise<void>((resolve, reject) => {
      owned.once("spawn", resolve);
      owned.once("error", reject);
    });
    if (owned.pid === undefined) throw new EmbeddingError("embedding.failed");
    diagnostics.emit({
      time: new Date().toISOString(),
      level: "info",
      component: "backend",
      event: "native.spawned",
      nativeRunId,
      ...(options.preparationId === undefined ? {} : { preparationId: options.preparationId }),
      buildIdentity: activeResources.buildIdentity,
      readiness,
      stdoutBytes,
      stderrBytes,
    });
    const identity = await processIdentity(owned.pid);
    if (!identity) {
      await completion;
      throw new EmbeddingError("embedding.failed");
    }
    signal.throwIfAborted();
    await recordProcess?.({ ...identity, nativeBuild: activeResources.buildIdentity });

    const ready = await pipeClient.waitReady(signal);
    await activeResources.assertUnchanged();
    signal.throwIfAborted();
    if (owned.exitCode !== null || owned.signalCode !== null) {
      throw new EmbeddingError("embedding.failed");
    }
    client = pipeClient;
    readiness = "ready";
    diagnostics.emit({
      time: new Date().toISOString(),
      level: "info",
      component: "backend",
      event: "native.readiness-confirmed",
      nativeRunId,
      ...(options.preparationId === undefined ? {} : { preparationId: options.preparationId }),
      buildIdentity: activeResources.buildIdentity,
      readiness,
      stdoutBytes,
      stderrBytes,
    });
    return ready.device;
  }

  async function launchLlamaHttp(
    signal: AbortSignal,
    deadline: number,
    activeResources: EmbeddingResources,
  ): Promise<ModelDevice> {
    const modelPath = config!.modelPath!;
    for (let attempt = 0; attempt < MAX_BIND_ATTEMPTS; attempt++) {
      signal.throwIfAborted();
      const port = await reservePort();
      signal.throwIfAborted();
      const secret = randomBytes(32).toString("hex");
      const alias = randomBytes(32).toString("hex");
      await activeResources.assertUnchanged();
      signal.throwIfAborted();
      const nativeRunId = randomUUID();
      let readiness: "pending" | "ready" | "failed" = "pending";
      let stdoutBytes = 0;
      let stderrBytes = 0;
      const owned = spawnProcess(
        activeResources.executable,
        llamaArguments(modelPath, port, alias, config),
        {
          stdio: ["pipe", "pipe", "pipe"],
          env: {
            ...platformEnvironment(),
            LLAMA_API_KEY: secret,
            LLAMA_PARENT_LIVENESS_STDIN: "1",
          },
          windowsHide: true,
        },
      );
      child = owned;
      completion = new Promise<void>((resolve) => {
        owned.once("close", (exitCode, exitSignal) => {
          const stopped = lifetime.signal.aborted;
          diagnostics.emit(
            nativeExitLogRecord({
              nativeRunId,
              ...(options.preparationId === undefined
                ? {}
                : { preparationId: options.preparationId }),
              buildIdentity: activeResources.buildIdentity,
              readiness,
              stopped,
              exitCode,
              signal: exitSignal,
              stdoutBytes,
              stderrBytes,
            }),
          );
          if (client) resolveExit();
          resolve();
        });
      });
      owned.stdout?.on("data", (chunk: Buffer | string) => {
        stdoutBytes += Buffer.byteLength(chunk);
      });
      owned.stderr?.on("data", (chunk: Buffer | string) => {
        stderrBytes += Buffer.byteLength(chunk);
      });
      owned.stdin?.on("error", () => {});
      await new Promise<void>((resolve, reject) => {
        owned.once("spawn", resolve);
        owned.once("error", reject);
      });
      if (owned.pid === undefined) throw new EmbeddingError("embedding.failed");
      diagnostics.emit({
        time: new Date().toISOString(),
        level: "info",
        component: "backend",
        event: "native.spawned",
        nativeRunId,
        ...(options.preparationId === undefined ? {} : { preparationId: options.preparationId }),
        buildIdentity: activeResources.buildIdentity,
        readiness,
        stdoutBytes,
        stderrBytes,
      });
      const identity = await processIdentity(owned.pid);
      if (!identity) {
        await completion;
        continue;
      }
      signal.throwIfAborted();
      await recordProcess?.({ ...identity, nativeBuild: activeResources.buildIdentity });
      const candidate = createLlamaClient(port, secret, alias);
      while (Date.now() < deadline && owned.exitCode === null && owned.signalCode === null) {
        signal.throwIfAborted();
        try {
          const probeTimeout = createTimeoutSignal(
            Math.min(STARTUP_PROBE_TIMEOUT_MS, Math.max(1, deadline - Date.now())),
          );
          const probeSignal = AbortSignal.any([signal, probeTimeout.signal]);
          try {
            await candidate.encode("hello", probeSignal);
            await activeResources.assertUnchanged();
            signal.throwIfAborted();
            if (owned.exitCode !== null || owned.signalCode !== null) break;
            client = {
              encode: (text, s) => candidate.encode(text, s),
              async encodeBatch(_kind, inputs, s) {
                const vectors: number[][] = [];
                for (const text of inputs) vectors.push(await candidate.encode(text, s));
                return vectors;
              },
            };
            readiness = "ready";
            diagnostics.emit({
              time: new Date().toISOString(),
              level: "info",
              component: "backend",
              event: "native.readiness-confirmed",
              nativeRunId,
              ...(options.preparationId === undefined
                ? {}
                : { preparationId: options.preparationId }),
              buildIdentity: activeResources.buildIdentity,
              readiness,
              stdoutBytes,
              stderrBytes,
            });
            return "cpu";
          } finally {
            probeTimeout.dispose();
          }
        } catch (error) {
          if (error instanceof EmbeddingError && error.code === "embedding.resource-invalid")
            throw error;
          signal.throwIfAborted();
          await Bun.sleep(STARTUP_POLL_MS);
        }
      }
      if (owned.exitCode === null && owned.signalCode === null)
        throw new EmbeddingError("embedding.deadline-exceeded");
      await completion;
    }
    throw new EmbeddingError("embedding.failed");
  }

  async function launch(signal: AbortSignal, deadline: number): Promise<ModelDevice> {
    if (!config?.modelPath) throw new EmbeddingError("embedding.not-configured");
    resources = await resolveResources(config.modelPath, signal);
    if (resources.protocol === "stdio-pipe") {
      return launchPipe(signal, resources);
    }
    return launchLlamaHttp(signal, deadline, resources);
  }

  function stop(deadline: number): Promise<void> {
    if (stopTask) return stopTask;
    lifetime.abort();
    client?.dispose?.();
    stopTask = (async () => {
      const startupSettled =
        !startTask || (await waitForSettlement(startTask, deadline - FORCE_KILL_WAIT_MS));
      const owned = child;
      if (owned && owned.exitCode === null && owned.signalCode === null) {
        // Closing stdin first triggers immediate _Exit(0) in stdio-pipe and parent-liveness modes.
        owned.stdin?.destroy();
        owned.kill("SIGTERM");
        await waitForSettlement(completion!, deadline - FORCE_KILL_WAIT_MS);
        if (owned.exitCode === null && owned.signalCode === null) owned.kill("SIGKILL");
        if (!(await waitForSettlement(completion!, deadline)))
          throw new EmbeddingError("embedding.deadline-exceeded");
      }
      if (!startupSettled) throw new EmbeddingError("embedding.deadline-exceeded");
      owned?.stdin?.destroy();
      resolveExit();
      await recordProcess?.(undefined);
    })().finally(() => {
      stopTask = undefined;
    });
    return stopTask;
  }

  async function checkedClient(): Promise<ActiveClient> {
    if (!client || lifetime.signal.aborted) throw new EmbeddingError("embedding.not-loaded");
    await resources!.assertUnchanged();
    return client;
  }

  return {
    start,
    stop,
    exited,
    encode: async (text, signal) => {
      const active = await checkedClient();
      const vector = await active.encode(text, signal);
      await resources!.assertUnchanged();
      return vector;
    },
    encodeBatch: async (kind, inputs, signal) => {
      const active = await checkedClient();
      const vectors = await active.encodeBatch(kind, inputs, signal);
      await resources!.assertUnchanged();
      return vectors;
    },
  };
}

async function reservePort(): Promise<number> {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close((error) => {
        if (error || !address || typeof address === "string")
          reject(new EmbeddingError("embedding.failed"));
        else resolve(address.port);
      });
    });
  });
}
