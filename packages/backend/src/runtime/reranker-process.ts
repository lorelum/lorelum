import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { noopEmitter, type LogEmitter } from "@lorelum/log";
import { DEFAULT_RERANKER_SETTINGS, type RerankerConfig } from "../config/reranker";
import { platformEnvironment } from "../config/launch";
import { waitForSettlement } from "../lifecycle/deadline";
import { createTimeoutSignal } from "../lifecycle/timeout";
import { EmbeddingError } from "../modules/embedding/errors";
import type { ModelDevice } from "../modules/embedding/model";
import type { PreparedRerankerResources, RerankerRuntime } from "../modules/reranker/model";
import { nativeExitLogRecord } from "./embedding-process";
import { createPipeRerankClient, type PipeRerankClient } from "./pipe-rerank-client";

const FORCE_KILL_WAIT_MS = 100;

export interface RerankerProcessDeps {
  createPipeClient?: typeof createPipeRerankClient;
  spawnProcess?(
    executable: string,
    args: readonly string[],
    options: Parameters<typeof spawn>[2],
  ): ReturnType<typeof spawn>;
}

export interface RerankerProcessOptions extends RerankerProcessDeps {
  readonly diagnostics?: LogEmitter;
  readonly preparationId?: string;
}

function rerankPipeArguments(
  modelPath: string,
  options: { threads?: number | undefined } = {},
): string[] {
  const threads = String(options.threads ?? DEFAULT_RERANKER_SETTINGS.threads);
  const envDevice = process.env.LORE_EMBED_DEVICE;
  const device = envDevice === "cpu" || envDevice === "metal" ? envDevice : "auto";
  return [
    "--stdio",
    "--mode",
    "rerank",
    "--model",
    modelPath,
    "--threads",
    threads,
    "--device",
    device,
  ];
}

/** Owns a single `lore-model --stdio --mode rerank` process lifetime. */
export function createRerankerProcess(
  config: PreparedRerankerResources & Pick<RerankerConfig, "threads">,
  options: RerankerProcessOptions = {},
): RerankerRuntime {
  const createPipeClient = options.createPipeClient ?? createPipeRerankClient;
  const spawnProcess = options.spawnProcess ?? spawn;
  const diagnostics = options.diagnostics ?? noopEmitter;
  let child: ReturnType<typeof spawn> | undefined;
  let completion: Promise<void> | undefined;
  let startTask: Promise<ModelDevice> | undefined;
  let stopTask: Promise<void> | undefined;
  let client: PipeRerankClient | undefined;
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

    const owned = spawnProcess(
      resources.executable,
      rerankPipeArguments(resources.modelPath, resources),
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: platformEnvironment(),
        windowsHide: true,
      },
    );
    child = owned;
    let pipeClient: PipeRerankClient | undefined;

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

    pipeClient = createPipeClient(owned.stdin, owned.stdout);

    await new Promise<void>((resolve, reject) => {
      owned.once("spawn", resolve);
      owned.once("error", reject);
    });
    if (owned.pid === undefined) throw new EmbeddingError("embedding.failed");

    const ready = await pipeClient.waitReady(signal);
    signal.throwIfAborted();
    if (owned.exitCode !== null || owned.signalCode !== null) {
      throw new EmbeddingError("embedding.failed");
    }
    client = pipeClient;
    readiness = "ready";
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
    scoreBatch: async (query, docs, signal) => {
      if (!client || lifetime.signal.aborted) throw new EmbeddingError("embedding.not-loaded");
      return client.scoreBatch(query, docs, signal);
    },
  };
}
