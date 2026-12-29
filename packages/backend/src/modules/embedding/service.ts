import { DEFAULT_EMBEDDING_SETTINGS } from "../../config/embedding";
import { createTimeoutSignal } from "../../lifecycle/timeout";
import { randomUUID } from "node:crypto";
import { waitForSettlement } from "../../lifecycle/deadline";
import { noopEmitter, withDiagnosticLevel, type LogEmitter, type TraceId } from "@lorelum/log";
import type { BackendSettings } from "../../config/model";
import type { ModelPreparation, ModelProgress, ModelStatus } from "./dto";
import {
  EmbeddingError,
  embeddingFailure,
  isEmbeddingInputError,
  type EmbeddingErrorCode,
  type ResourceFailure,
} from "./errors";
import {
  ENCODING_ID,
  HYBRID_ENCODING_ID,
  EMBEDDING_MODEL,
  type EmbeddingRuntime,
  type EmbeddingResult,
  type ModelDevice,
  type ModelState,
  type PreparedEmbeddingResources,
} from "./model";

const SHUTDOWN_DRAIN_RESERVE_MS = 200;
const MAX_BATCH_TIMEOUT_MS = 120_000;
const PER_DOCUMENT_TIMEOUT_MS = 1_500;
export const DEFAULT_MAX_QUEUED_EMBEDDINGS = 32;

export interface EmbedRequestOptions {
  readonly signal?: AbortSignal | undefined;
}

interface QueuedEmbed {
  readonly kind: "query" | "document" | "hybrid";
  readonly inputs: readonly string[];
  readonly deadline: number;
  readonly signal?: AbortSignal | undefined;
  readonly resolve: (value: EmbeddingResult) => void;
  readonly reject: (error: EmbeddingError) => void;
  timer?: ReturnType<typeof setTimeout> | undefined;
  onAbort?: (() => void) | undefined;
  settled: boolean;
}

export interface PreparationDiagnosticContext {
  readonly traceId?: TraceId | undefined;
  readonly requestId?: string | undefined;
  readonly diagnosticLevel?: "debug" | undefined;
}

export interface EmbeddingServiceOptions {
  readonly intelNpuInstalled?: boolean;
  readonly createRuntime: (
    prepared?: PreparedEmbeddingResources,
    preparationId?: string,
  ) => EmbeddingRuntime;
  readonly prepareModel?: (
    signal: AbortSignal,
    progress: (value: ModelProgress) => void,
    diagnostics: LogEmitter,
  ) => Promise<PreparedEmbeddingResources>;
  readonly threads?: number;
  readonly settings: BackendSettings;
  readonly maxQueuedRequests?: number;
  /** Publishes durable Backend activity before a preparation can begin. */
  readonly onPreparationActivityChange?: (active: boolean) => Promise<void>;
  /** Best-effort local lifecycle facts; never changes model state or errors. */
  readonly diagnostics?: LogEmitter;
}
export function createEmbeddingService(options: EmbeddingServiceOptions) {
  const diagnostics = options.diagnostics ?? noopEmitter;
  const threads = options.threads ?? DEFAULT_EMBEDDING_SETTINGS.threads;
  const maxQueuedRequests = Math.max(0, options.maxQueuedRequests ?? DEFAULT_MAX_QUEUED_EMBEDDINGS);
  const encodingId = ENCODING_ID;
  let hybridFailed = false;
  let hybridOwner: EmbeddingRuntime | undefined;
  let progress: ModelProgress | undefined;
  let state: ModelState = "unloaded";
  let device: ModelDevice = "cpu";
  let failure: EmbeddingErrorCode | undefined;
  let resourceFailure: ResourceFailure | undefined;
  let runtime: EmbeddingRuntime | undefined;
  let loading: Promise<ModelStatus> | undefined;
  let preparationId: string | undefined;
  let unloading: Promise<ModelStatus> | undefined;
  let inflight: Promise<EmbeddingResult> | undefined;
  let startup: AbortController | undefined;
  let unloadDeadline: number | undefined;
  const queryQueue: QueuedEmbed[] = [];
  const documentQueue: QueuedEmbed[] = [];
  const queuedCount = () => queryQueue.length + documentQueue.length;
  function cleanupWaiter(entry: QueuedEmbed) {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    if (entry.signal !== undefined && entry.onAbort !== undefined) {
      entry.signal.removeEventListener("abort", entry.onAbort);
      entry.onAbort = undefined;
    }
  }
  function removeFromQueue(entry: QueuedEmbed) {
    const queue = entry.kind === "query" ? queryQueue : documentQueue;
    const index = queue.indexOf(entry);
    if (index !== -1) queue.splice(index, 1);
  }
  function drainWaiters(makeError: () => EmbeddingError) {
    const drained = [...queryQueue.splice(0), ...documentQueue.splice(0)];
    for (const entry of drained) {
      if (entry.settled) continue;
      entry.settled = true;
      cleanupWaiter(entry);
      entry.reject(makeError());
    }
  }
  const status = (): ModelStatus => ({
    state,
    encodingId,
    threads,
    ...(progress ? { progress } : {}),
    device: state === "ready" ? device : "cpu",
    ...(state === "ready" && !hybridFailed && runtime?.npuReady
      ? { acceleration: "intel-npu" as const }
      : {}),
    dimensions: EMBEDDING_MODEL.dimensions,
    ...(failure ? { error: failure } : {}),
    ...(resourceFailure === undefined ? {} : { resource: resourceFailure }),
  });
  async function recycle(handle: EmbeddingRuntime, deadline: number) {
    await handle.stop(deadline);
    if (runtime === handle) runtime = undefined;
  }
  async function recover(error: EmbeddingError, handle?: EmbeddingRuntime): Promise<never> {
    progress = undefined;
    if (state !== "unloading") {
      state = "failed";
      failure = error.code;
      resourceFailure = error.resource;
      drainWaiters(() => new EmbeddingError("embedding.not-loaded"));
    }
    if (handle) {
      try {
        await recycle(handle, unloadDeadline ?? Date.now() + options.settings.shutdownTimeoutMs);
        if (error.code === "embedding.npu-failed" && state === "failed") {
          state = "unloaded";
          failure = undefined;
        }
      } catch (cleanupError) {
        // Keep the public operation error stable and retain ownership for a later cleanup retry.
        throw new EmbeddingError(
          error.code,
          { cause: new AggregateError([error, cleanupError]) },
          error.resource,
        );
      }
    }
    throw error;
  }
  function load(): Promise<ModelStatus> {
    if (state === "unloading") return Promise.reject(new EmbeddingError("embedding.busy"));
    if (loading) return loading;
    if (state === "ready") return Promise.resolve(status());
    if (runtime || inflight || queuedCount() > 0)
      return Promise.reject(new EmbeddingError("embedding.busy"));
    preparationId = randomUUID();
    const activePreparationId = preparationId;
    const preparationStartedAt = Date.now();
    state = "loading";
    progress = { phase: "resolving" };
    failure = undefined;
    resourceFailure = undefined;
    startup = new AbortController();
    const signal = startup.signal;
    diagnostics.emit({
      time: new Date().toISOString(),
      level: "info",
      component: "backend",
      event: "backend.preparation.started",
      preparationId: activePreparationId,
    });
    loading = Promise.resolve().then(async () => {
      let handle: EmbeddingRuntime | undefined;
      let activityPublished = false;
      try {
        diagnostics.emit({
          level: "debug",
          component: "backend",
          event: "backend.preparation.resolving",
          preparationId: activePreparationId,
          encodingId,
          threads,
        });
        if (options.onPreparationActivityChange !== undefined) {
          await options.onPreparationActivityChange(true);
          activityPublished = true;
        }
        signal.throwIfAborted();
        const preparationDiagnostics: LogEmitter = {
          emit: (input) => diagnostics.emit({ ...input, preparationId: activePreparationId }),
        };
        const prepared = await options.prepareModel?.(
          signal,
          (value) => {
            if (state === "loading" && !signal.aborted) progress = value;
          },
          preparationDiagnostics,
        );
        signal.throwIfAborted();
        progress = { phase: "starting" };
        handle = options.createRuntime(prepared, activePreparationId);
        runtime = handle;
        const activeDevice = await handle.start(
          signal,
          Date.now() + options.settings.startupTimeoutMs,
        );
        signal.throwIfAborted();
        if (state !== "loading") throw new EmbeddingError("embedding.busy");
        device = activeDevice ?? "cpu";
        state = "ready";
        progress = undefined;
        diagnostics.emit({
          time: new Date().toISOString(),
          level: "info",
          component: "backend",
          event: "backend.preparation.ready",
          preparationId: activePreparationId,
          durationMs: Date.now() - preparationStartedAt,
        });
        const active = handle;
        void handle.exited.then(() => {
          if (runtime === active && state === "ready") {
            // A failed accelerator can take its host down before or after the pipe rejects.
            const retryOnCpu = hybridOwner === active;
            if (retryOnCpu) hybridFailed = true;
            state = retryOnCpu ? "unloaded" : "failed";
            device = "cpu";
            failure = retryOnCpu ? undefined : "embedding.failed";
            resourceFailure = undefined;
            runtime = undefined;
            drainWaiters(() => new EmbeddingError("embedding.not-loaded"));
          }
        });
        return status();
      } catch (error) {
        const visible =
          signal.aborted && state !== "unloading"
            ? new EmbeddingError("embedding.deadline-exceeded")
            : embeddingFailure(error);
        diagnostics.emit({
          time: new Date().toISOString(),
          level: "error",
          component: "backend",
          event: "backend.preparation.failed",
          preparationId: activePreparationId,
          durationMs: Date.now() - preparationStartedAt,
          code: visible.code,
          ...(visible.resource === undefined ? {} : { resource: visible.resource }),
          error,
        });
        return await recover(visible, handle);
      } finally {
        loading = undefined;
        if (activityPublished) {
          try {
            await options.onPreparationActivityChange?.(false);
          } catch {
            // A failed clear remains conservative: activity inspection will defer recovery.
          }
        }
      }
    });
    return loading;
  }
  function unload(
    deadline = Date.now() + options.settings.shutdownTimeoutMs,
  ): Promise<ModelStatus> {
    if (unloading) return unloading;
    const activePreparationId = preparationId;
    state = "unloading";
    preparationId = undefined;
    progress = undefined;
    unloadDeadline = deadline;
    startup?.abort();
    drainWaiters(() => new EmbeddingError("embedding.busy"));
    unloading = Promise.resolve().then(async () => {
      try {
        // A submitted native request must finish or its owned process must exit.
        if (inflight) await waitForSettlement(inflight, deadline - SHUTDOWN_DRAIN_RESERVE_MS);
        const handle = runtime;
        if (handle) await recycle(handle, deadline);
        if (loading && !(await waitForSettlement(loading, deadline)))
          throw new EmbeddingError("embedding.deadline-exceeded");
        if (inflight && !(await waitForSettlement(inflight, deadline)))
          throw new EmbeddingError("embedding.deadline-exceeded");
        if (runtime) throw new EmbeddingError("embedding.deadline-exceeded");
        state = "unloaded";
        device = "cpu";
        failure = undefined;
        resourceFailure = undefined;
        diagnostics.emit({
          time: new Date().toISOString(),
          level: "info",
          component: "backend",
          event: "backend.preparation.unloaded",
          ...(activePreparationId === undefined ? {} : { preparationId: activePreparationId }),
        });
        return status();
      } catch (error) {
        state = "failed";
        const visible = embeddingFailure(error);
        failure = visible.code;
        resourceFailure = visible.resource;
        diagnostics.emit({
          time: new Date().toISOString(),
          level: "error",
          component: "backend",
          event: "backend.preparation.unload-failed",
          ...(activePreparationId === undefined ? {} : { preparationId: activePreparationId }),
          code: visible.code,
          error,
        });
        throw visible;
      } finally {
        unloading = undefined;
        unloadDeadline = undefined;
      }
    });
    return unloading;
  }
  function launchEncode(
    kind: QueuedEmbed["kind"],
    inputs: readonly string[],
    budgetMs: number,
    resolve: (value: EmbeddingResult) => void,
    reject: (error: EmbeddingError) => void,
  ) {
    const handle = runtime;
    if (state !== "ready" || !handle) {
      reject(new EmbeddingError(state === "unloading" ? "embedding.busy" : "embedding.not-loaded"));
      return;
    }
    if (kind === "hybrid" && (hybridFailed || !handle.npuReady)) {
      reject(new EmbeddingError("embedding.npu-failed"));
      return;
    }
    hybridOwner = kind === "hybrid" ? handle : undefined;
    const timeout = createTimeoutSignal(budgetMs);
    const signal = timeout.signal;
    const work = async (): Promise<EmbeddingResult> => {
      try {
        const vectors = await handle.encodeBatch(inputs, signal, kind);
        signal.throwIfAborted();
        if (runtime !== handle) throw new EmbeddingError("embedding.not-loaded");
        hybridOwner = undefined;
        return { encodingId: kind === "hybrid" ? HYBRID_ENCODING_ID : encodingId, vectors };
      } catch (error) {
        if (
          !signal.aborted &&
          error instanceof EmbeddingError &&
          isEmbeddingInputError(error.code)
        ) {
          hybridOwner = undefined;
          throw error;
        }
        const visible = signal.aborted
          ? new EmbeddingError("embedding.deadline-exceeded", { cause: error })
          : embeddingFailure(error);
        diagnostics.emit({
          time: new Date().toISOString(),
          level: "error",
          component: "backend",
          event: "backend.embedding.failed",
          kind,
          batchSize: inputs.length,
          code: visible.code,
          error,
        });
        if (kind !== "hybrid" || state === "unloading") return recover(visible, handle);
        hybridFailed = true;
        hybridOwner = undefined;
        // Only a correlated device error leaves a usable CPU pipe.
        if (visible.code === "embedding.npu-failed") throw visible;
        const failed = new EmbeddingError("embedding.npu-failed", { cause: visible });
        if (runtime !== handle) throw failed;
        return recover(failed, handle);
      } finally {
        timeout.dispose();
      }
    };
    const run = work();
    inflight = run;
    void run.then(
      (result) => {
        if (inflight === run) inflight = undefined;
        pumpQueue();
        resolve(result);
      },
      (error: unknown) => {
        if (inflight === run) inflight = undefined;
        pumpQueue();
        reject(embeddingFailure(error));
      },
    );
  }
  function pumpQueue() {
    while (!inflight) {
      const entry = queryQueue.shift() ?? documentQueue.shift();
      if (!entry) return;
      if (entry.settled) continue;
      entry.settled = true;
      cleanupWaiter(entry);
      if (entry.signal?.aborted) {
        entry.reject(
          new EmbeddingError("embedding.deadline-exceeded", { cause: entry.signal.reason }),
        );
        continue;
      }
      const remainingMs = entry.deadline - Date.now();
      if (remainingMs <= 0) {
        entry.reject(new EmbeddingError("embedding.deadline-exceeded"));
        continue;
      }
      if (state !== "ready" || !runtime) {
        entry.reject(
          new EmbeddingError(state === "unloading" ? "embedding.busy" : "embedding.not-loaded"),
        );
        continue;
      }
      launchEncode(entry.kind, entry.inputs, remainingMs, entry.resolve, entry.reject);
    }
  }
  function embed(
    kind: QueuedEmbed["kind"],
    inputs: readonly string[],
    requestOptions?: EmbedRequestOptions,
  ): Promise<EmbeddingResult> {
    if (state === "loading" || state === "unloading") {
      return Promise.reject(new EmbeddingError("embedding.busy"));
    }
    if (state !== "ready" || !runtime) {
      return Promise.reject(new EmbeddingError("embedding.not-loaded"));
    }
    const callerSignal = requestOptions?.signal;
    if (callerSignal?.aborted) {
      return Promise.reject(
        new EmbeddingError("embedding.deadline-exceeded", { cause: callerSignal.reason }),
      );
    }
    const budgetMs =
      kind !== "query" && inputs.length > 1
        ? Math.max(
            options.settings.requestTimeoutMs,
            Math.min(MAX_BATCH_TIMEOUT_MS, inputs.length * PER_DOCUMENT_TIMEOUT_MS),
          )
        : options.settings.requestTimeoutMs;
    if (!inflight) {
      return new Promise<EmbeddingResult>((resolve, reject) => {
        launchEncode(kind, inputs, budgetMs, resolve, reject);
      });
    }
    if (queuedCount() >= maxQueuedRequests) {
      return Promise.reject(new EmbeddingError("embedding.busy"));
    }
    const deadline = Date.now() + budgetMs;
    return new Promise<EmbeddingResult>((resolve, reject) => {
      const entry: QueuedEmbed = {
        kind,
        inputs,
        deadline,
        signal: callerSignal,
        resolve,
        reject,
        settled: false,
      };
      const abortWaiting = (cause?: unknown) => {
        if (entry.settled) return;
        entry.settled = true;
        removeFromQueue(entry);
        cleanupWaiter(entry);
        entry.reject(
          new EmbeddingError(
            "embedding.deadline-exceeded",
            cause === undefined ? undefined : { cause },
          ),
        );
      };
      entry.timer = setTimeout(() => abortWaiting(), Math.max(1, deadline - Date.now()));
      if (callerSignal !== undefined) {
        entry.onAbort = () => abortWaiting(callerSignal.reason);
        callerSignal.addEventListener("abort", entry.onAbort, { once: true });
      }
      (kind === "query" ? queryQueue : documentQueue).push(entry);
    });
  }
  function recordPreparationAcceptance(context?: PreparationDiagnosticContext) {
    if (context?.traceId === undefined) return;
    withDiagnosticLevel(diagnostics, context.diagnosticLevel).emit({
      level: "info",
      component: "backend",
      event: "trace.preparation.accepted",
      traceId: context.traceId,
      requestId: context.requestId ?? randomUUID(),
      preparationId,
    });
  }
  function beginLoad(context?: PreparationDiagnosticContext): ModelStatus {
    if (state === "unloading" || (!loading && state !== "ready" && (runtime || inflight)))
      throw new EmbeddingError("embedding.busy");
    // HTTP accepts immediately; the shared task owns its error/status until completion.
    void load().catch(() => {});
    recordPreparationAcceptance(context);
    return status();
  }
  function modelPreparation(id: string) {
    if (id !== preparationId) throw new EmbeddingError("embedding.preparation-expired");
    return { preparationId: id, status: status() };
  }
  function beginModelPreparation(context?: PreparationDiagnosticContext): ModelPreparation {
    if (state === "failed")
      throw new EmbeddingError(failure ?? "embedding.failed", undefined, resourceFailure);
    if (state === "unloading" || (!loading && state !== "ready" && (runtime || inflight)))
      throw new EmbeddingError("embedding.busy");
    void load().catch(() => {});
    preparationId ??= randomUUID();
    recordPreparationAcceptance(context);
    return { preparationId, status: status() };
  }
  async function waitModelPreparation(id: string): Promise<ModelStatus> {
    modelPreparation(id);
    if (loading) await loading;
    const current = modelPreparation(id).status;
    if (current.state === "failed")
      throw new EmbeddingError(current.error ?? "embedding.failed", undefined, current.resource);
    if (current.state !== "ready") throw new EmbeddingError("embedding.not-loaded");
    return current;
  }
  function embedQuery(inputs: readonly string[], requestOptions?: EmbedRequestOptions) {
    if (state === "loading") return Promise.reject(new EmbeddingError("embedding.not-loaded"));
    return embed("query", inputs, requestOptions);
  }
  return {
    status,
    ...(options.intelNpuInstalled
      ? {
          npu: {
            available: () => state === "ready" && !hybridFailed && runtime?.npuReady === true,
            prepare: async () => !hybridFailed && (await runtime?.prepareNpu?.()) === true,
            embed: (inputs: readonly string[]) => embed("hybrid", inputs),
          },
        }
      : {}),
    beginLoad,
    load,
    unload,
    embed: (
      kind: "document" | "query",
      inputs: readonly string[],
      requestOptions?: EmbedRequestOptions,
    ) => embed(kind, inputs, requestOptions),
    embedQuery,
    beginModelPreparation,
    modelPreparation,
    waitModelPreparation,
  };
}
export type EmbeddingService = ReturnType<typeof createEmbeddingService>;
