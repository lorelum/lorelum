import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { noopEmitter, type LogEmitter, type LogEventInput } from "@lorelum/log";
import { DEFAULT_EMBEDDING_SETTINGS, type EmbeddingConfig } from "../config/embedding";
import { platformEnvironment } from "../config/launch";
import { npuPaths, verifyNpuComponents } from "./native/intel-npu";
import { waitForSettlement } from "../lifecycle/deadline";
import { createTimeoutSignal } from "../lifecycle/timeout";
import { EmbeddingError } from "../modules/embedding/errors";
import type {
  EmbeddingRuntime,
  ModelDevice,
  PreparedEmbeddingResources,
} from "../modules/embedding/model";
import { createPipeEmbeddingClient, type PipeEmbeddingClient } from "./pipe-embedding-client";

const FORCE_KILL_WAIT_MS = 100;

/** Collaboration seams for tests; production callers use the defaults. */
export interface EmbeddingProcessDeps {
  createPipeClient?: typeof createPipeEmbeddingClient;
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

function pipeArguments(
  modelPath: string,
  options: { threads?: number | undefined } = {},
): string[] {
  const threads = String(options.threads ?? DEFAULT_EMBEDDING_SETTINGS.threads);
  const envDevice = process.env.LORE_EMBED_DEVICE;
  const device = envDevice === "cpu" || envDevice === "metal" ? envDevice : "auto";
  return ["--stdio", "--model", modelPath, "--threads", threads, "--device", device];
}

/** Owns a single lore-model stdio-pipe process lifetime, including startup and shutdown. */
export function createEmbeddingProcess(
  config: PreparedEmbeddingResources & Pick<EmbeddingConfig, "threads">,
  options: EmbeddingProcessOptions = {},
): EmbeddingRuntime {
  const createPipeClient = options.createPipeClient ?? createPipeEmbeddingClient;
  const spawnProcess = options.spawnProcess ?? spawn;
  const diagnostics = options.diagnostics ?? noopEmitter;
  let child: ReturnType<typeof spawn> | undefined;
  let completion: Promise<void> | undefined;
  let startTask: Promise<ModelDevice> | undefined;
  let stopTask: Promise<void> | undefined;
  let client: PipeEmbeddingClient | undefined;
  const npu = npuPaths(config.executable);
  let npuPreparation: Promise<boolean> | undefined;
  async function prepareNpu(): Promise<boolean> {
    if (!npu || !client?.prepareNpu || lifetime.signal.aborted) return false;
    if (client.npuReady) return true;
    const prepare = client.prepareNpu;
    // Share pending work and retain failure for this process. Only idle release
    // after success needs a new preparation.
    npuPreparation ??= verifyNpuComponents(npu.directory, npu.cache, lifetime.signal)
      .then(() => prepare(lifetime.signal))
      .then((ok) => {
        if (!ok) throw new Error("Intel NPU unavailable");
        npuPreparation = undefined;
        return !lifetime.signal.aborted;
      })
      .catch((error) => {
        if (!lifetime.signal.aborted)
          diagnostics.emit({
            time: new Date().toISOString(),
            component: "backend",
            event: "native.npu-unavailable",
            level: "warn",
            error,
          });
        return false;
      });
    return npuPreparation;
  }
  const lifetime = new AbortController();
  let resolveExit!: () => void;
  const exited = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });

  function start(signal: AbortSignal, deadline: number): Promise<ModelDevice> {
    if (startTask) return startTask;
    const timeout = createTimeoutSignal(Math.max(1, deadline - Date.now()));
    const combined = AbortSignal.any([signal, lifetime.signal, timeout.signal]);
    startTask = launch(combined)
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

  async function launch(signal: AbortSignal): Promise<ModelDevice> {
    const resources = config;
    const nativeRunId = randomUUID();
    let readiness: "pending" | "ready" | "failed" = "pending";
    let stdoutBytes = 0;
    let stderrBytes = 0;

    const env = platformEnvironment();
    if (npu) {
      env.LORE_INTEL_NPU_ROOT = npu.directory;
      env.LORE_INTEL_NPU_CACHE = npu.cache;
    }
    const owned = spawnProcess(
      resources.executable,
      pipeArguments(resources.modelPath, resources),
      {
        stdio: ["pipe", "pipe", "pipe"],
        env,
        windowsHide: true,
      },
    );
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
            buildIdentity: resources.buildIdentity,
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
    pipeClient = createPipeClient(owned.stdin, owned.stdout);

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
      buildIdentity: resources.buildIdentity,
      readiness,
      stdoutBytes,
      stderrBytes,
    });

    const ready = await pipeClient.waitReady(signal);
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
      buildIdentity: resources.buildIdentity,
      readiness,
      stdoutBytes,
      stderrBytes,
    });
    return ready.device;
  }

  function stop(deadline: number): Promise<void> {
    if (stopTask) return stopTask;
    lifetime.abort();
    client?.dispose();
    stopTask = (async () => {
      const startupSettled =
        !startTask || (await waitForSettlement(startTask, deadline - FORCE_KILL_WAIT_MS));
      const owned = child;
      if (owned && owned.exitCode === null && owned.signalCode === null) {
        // Closing stdin triggers immediate _Exit(0) in lore-model's stdin reader thread.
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
    })().finally(() => {
      stopTask = undefined;
    });
    return stopTask;
  }

  return {
    start,
    stop,
    exited,
    prepareNpu,
    get npuReady() {
      return client?.npuReady === true;
    },
    encodeBatch: async (inputs, signal, kind = "document") => {
      if (!client || lifetime.signal.aborted) throw new EmbeddingError("embedding.not-loaded");
      if (kind === "hybrid" && !client.npuReady) throw new EmbeddingError("embedding.npu-failed");
      return client.encodeBatch(kind, inputs, signal);
    },
  };
}
