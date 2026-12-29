import {
  blendRerankWithStage1,
  type QueryRerankerPort,
  type RerankRequest,
  type RerankResultItem,
} from "@lorelum/engine";
import { noopEmitter, type LogEmitter } from "@lorelum/log";
import { randomUUID } from "node:crypto";
import { DEFAULT_RERANKER_SETTINGS } from "../../config/reranker";
import type { BackendSettings } from "../../config/model";
import { waitForSettlement } from "../../lifecycle/deadline";
import { createTimeoutSignal } from "../../lifecycle/timeout";
import type { ModelProgress, RerankerStatus } from "../embedding/dto";
import {
  EmbeddingError,
  embeddingFailure,
  type EmbeddingErrorCode,
  type ResourceFailure,
} from "../embedding/errors";
import type { ModelDevice } from "../embedding/model";
import {
  DEFAULT_RERANKER_CANDIDATE_WIDTH,
  type PreparedRerankerResources,
  type RerankerRuntime,
  type RerankerState,
} from "./model";

const SHUTDOWN_DRAIN_RESERVE_MS = 200;
export const DEFAULT_MAX_QUEUED_RERANKS = 16;

interface QueuedRerank {
  readonly query: string;
  readonly docs: readonly string[];
  readonly deadline: number;
  readonly signal?: AbortSignal | undefined;
  readonly resolve: (scores: number[]) => void;
  readonly reject: (error: EmbeddingError) => void;
  timer?: ReturnType<typeof setTimeout> | undefined;
  onAbort?: (() => void) | undefined;
  settled: boolean;
}

export interface RerankerServiceOptions {
  readonly enabled?: boolean;
  readonly threads?: number;
  readonly timeoutMs?: number;
  readonly candidateWidth?: number;
  readonly settings: BackendSettings;
  readonly maxQueuedRequests?: number;
  readonly createRuntime: (
    prepared?: PreparedRerankerResources,
    preparationId?: string,
  ) => RerankerRuntime;
  readonly prepareModel?: (
    signal: AbortSignal,
    progress: (value: ModelProgress) => void,
    diagnostics: LogEmitter,
  ) => Promise<PreparedRerankerResources>;
  /** Publishes durable Backend activity while reranker preparation is in flight. */
  readonly onPreparationActivityChange?: (active: boolean) => Promise<void>;
  readonly diagnostics?: LogEmitter;
}

/**
 * Independent local cross-encoder reranker lifecycle and non-blocking query adapter.
 * Failures, timeouts, and background preparation never disrupt embedding or indexing.
 */
export function createRerankerService(options: RerankerServiceOptions) {
  const diagnostics = options.diagnostics ?? noopEmitter;
  const enabled = options.enabled ?? DEFAULT_RERANKER_SETTINGS.enabled;
  const threads = options.threads ?? DEFAULT_RERANKER_SETTINGS.threads;
  const timeoutMs = options.timeoutMs ?? DEFAULT_RERANKER_SETTINGS.timeoutMs;
  const candidateWidth = options.candidateWidth ?? DEFAULT_RERANKER_CANDIDATE_WIDTH;
  const maxQueuedRequests = Math.max(0, options.maxQueuedRequests ?? DEFAULT_MAX_QUEUED_RERANKS);

  let state: RerankerState = enabled ? "unloaded" : "disabled";
  let device: ModelDevice = "cpu";
  let progress: ModelProgress | undefined;
  let failure: EmbeddingErrorCode | undefined;
  let resourceFailure: ResourceFailure | undefined;
  let runtime: RerankerRuntime | undefined;
  let loading: Promise<RerankerStatus> | undefined;
  let unloading: Promise<RerankerStatus> | undefined;
  let inflight: Promise<number[]> | undefined;
  let startup: AbortController | undefined;
  let unloadDeadline: number | undefined;
  let autoPrepareAttempted = false;
  const queue: QueuedRerank[] = [];

  const status = (): RerankerStatus => ({
    enabled,
    state,
    device: state === "ready" ? device : "cpu",
    threads,
    ...(progress ? { progress } : {}),
    ...(failure ? { error: failure } : {}),
    ...(resourceFailure === undefined ? {} : { resource: resourceFailure }),
  });

  function cleanupWaiter(entry: QueuedRerank) {
    if (entry.timer !== undefined) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    if (entry.signal !== undefined && entry.onAbort !== undefined) {
      entry.signal.removeEventListener("abort", entry.onAbort);
      entry.onAbort = undefined;
    }
  }

  function drainWaiters(makeError: () => EmbeddingError) {
    const drained = queue.splice(0);
    for (const entry of drained) {
      if (entry.settled) continue;
      entry.settled = true;
      cleanupWaiter(entry);
      entry.reject(makeError());
    }
  }

  async function recycle(handle: RerankerRuntime, deadline: number) {
    await handle.stop(deadline);
    if (runtime === handle) runtime = undefined;
  }

  async function recover(error: EmbeddingError, handle?: RerankerRuntime): Promise<never> {
    progress = undefined;
    if (state !== "unloading" && state !== "disabled") {
      state = "failed";
      failure = error.code;
      resourceFailure = error.resource;
      drainWaiters(() => new EmbeddingError("embedding.not-loaded"));
    }
    if (handle) {
      try {
        await recycle(handle, unloadDeadline ?? Date.now() + options.settings.shutdownTimeoutMs);
      } catch (cleanupError) {
        throw new EmbeddingError(
          error.code,
          { cause: new AggregateError([error, cleanupError]) },
          error.resource,
        );
      }
    }
    throw error;
  }

  function load(): Promise<RerankerStatus> {
    if (!enabled) return Promise.resolve(status());
    if (state === "unloading") return Promise.reject(new EmbeddingError("embedding.busy"));
    if (loading) return loading;
    if (state === "ready") return Promise.resolve(status());
    if (runtime || inflight || queue.length > 0) {
      return Promise.reject(new EmbeddingError("embedding.busy"));
    }

    autoPrepareAttempted = true;
    const preparationId = randomUUID();
    const startedAt = Date.now();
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
      event: "backend.reranker.preparation.started",
      preparationId,
    });

    loading = Promise.resolve().then(async () => {
      let handle: RerankerRuntime | undefined;
      let activityPublished = false;
      try {
        if (options.onPreparationActivityChange !== undefined) {
          await options.onPreparationActivityChange(true);
          activityPublished = true;
        }
        signal.throwIfAborted();
        const preparationDiagnostics: LogEmitter = {
          emit: (input) => diagnostics.emit({ ...input, preparationId }),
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
        handle = options.createRuntime(prepared, preparationId);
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
          event: "backend.reranker.preparation.ready",
          preparationId,
          device,
          durationMs: Date.now() - startedAt,
        });
        const active = handle;
        void handle.exited.then(() => {
          if (runtime === active && state === "ready") {
            state = "failed";
            device = "cpu";
            failure = "embedding.failed";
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
          level: "warn",
          component: "backend",
          event: "backend.reranker.preparation.failed",
          preparationId,
          durationMs: Date.now() - startedAt,
          code: visible.code,
          ...(visible.resource === undefined ? {} : { resource: visible.resource }),
          error,
        });
        return await recover(visible, handle);
      } finally {
        loading = undefined;
        if (activityPublished) {
          await options.onPreparationActivityChange?.(false).catch(() => undefined);
        }
      }
    });
    return loading;
  }

  function beginLoad(): RerankerStatus {
    if (!enabled) return status();
    if (state === "unloading" || state === "ready" || loading) return status();
    if (runtime || inflight) return status();
    void load().catch(() => {});
    return status();
  }

  function unload(
    deadline = Date.now() + options.settings.shutdownTimeoutMs,
  ): Promise<RerankerStatus> {
    if (!enabled) return Promise.resolve(status());
    if (unloading) return unloading;
    if (state === "unloaded" && !runtime && !loading && !inflight) {
      return Promise.resolve(status());
    }
    state = "unloading";
    progress = undefined;
    unloadDeadline = deadline;
    startup?.abort();
    drainWaiters(() => new EmbeddingError("embedding.busy"));
    unloading = Promise.resolve().then(async () => {
      try {
        if (inflight) await waitForSettlement(inflight, deadline - SHUTDOWN_DRAIN_RESERVE_MS);
        const handle = runtime;
        if (handle) await recycle(handle, deadline);
        if (loading && !(await waitForSettlement(loading, deadline))) {
          throw new EmbeddingError("embedding.deadline-exceeded");
        }
        if (inflight && !(await waitForSettlement(inflight, deadline))) {
          throw new EmbeddingError("embedding.deadline-exceeded");
        }
        if (runtime) throw new EmbeddingError("embedding.deadline-exceeded");
        state = "unloaded";
        device = "cpu";
        failure = undefined;
        resourceFailure = undefined;
        autoPrepareAttempted = false;
        return status();
      } catch (error) {
        state = "failed";
        const visible = embeddingFailure(error);
        failure = visible.code;
        resourceFailure = visible.resource;
        throw visible;
      } finally {
        unloading = undefined;
        unloadDeadline = undefined;
      }
    });
    return unloading;
  }

  function launchScore(
    query: string,
    docs: readonly string[],
    budgetMs: number,
    callerSignal: AbortSignal | undefined,
    resolve: (scores: number[]) => void,
    reject: (error: EmbeddingError) => void,
  ) {
    const handle = runtime;
    if (state !== "ready" || !handle) {
      reject(new EmbeddingError(state === "unloading" ? "embedding.busy" : "embedding.not-loaded"));
      return;
    }
    const timeout = createTimeoutSignal(budgetMs, callerSignal);
    const signal = timeout.signal;
    const work = async (): Promise<number[]> => {
      try {
        const scores = await handle.scoreBatch(query, docs, signal);
        signal.throwIfAborted();
        if (runtime !== handle) throw new EmbeddingError("embedding.not-loaded");
        return scores;
      } catch (error) {
        const visible = signal.aborted
          ? new EmbeddingError("embedding.deadline-exceeded", { cause: error })
          : embeddingFailure(error);
        diagnostics.emit({
          time: new Date().toISOString(),
          level: "warn",
          component: "backend",
          event: "backend.reranker.score-failed",
          candidateCount: docs.length,
          code: visible.code,
          error,
        });
        return recover(visible, handle);
      } finally {
        timeout.dispose();
      }
    };
    const run = work();
    inflight = run;
    void run.then(
      (scores) => {
        if (inflight === run) inflight = undefined;
        pumpQueue();
        resolve(scores);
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
      const entry = queue.shift();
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
      launchScore(entry.query, entry.docs, remainingMs, entry.signal, entry.resolve, entry.reject);
    }
  }

  function score(
    query: string,
    docs: readonly string[],
    requestOptions?: { readonly signal?: AbortSignal | undefined; readonly timeoutMs?: number },
  ): Promise<number[]> {
    if (!enabled) return Promise.reject(new EmbeddingError("embedding.not-loaded"));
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
    const budgetMs = Math.max(1, requestOptions?.timeoutMs ?? timeoutMs);
    if (!inflight) {
      return new Promise<number[]>((resolve, reject) => {
        launchScore(query, docs, budgetMs, callerSignal, resolve, reject);
      });
    }
    if (queue.length >= maxQueuedRequests) {
      return Promise.reject(new EmbeddingError("embedding.busy"));
    }
    const deadline = Date.now() + budgetMs;
    return new Promise<number[]>((resolve, reject) => {
      const entry: QueuedRerank = {
        query,
        docs,
        deadline,
        signal: callerSignal,
        resolve,
        reject,
        settled: false,
      };
      const abortWaiting = (cause?: unknown) => {
        if (entry.settled) return;
        entry.settled = true;
        const idx = queue.indexOf(entry);
        if (idx !== -1) queue.splice(idx, 1);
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
      queue.push(entry);
    });
  }

  /**
   * Non-blocking Engine `QueryRerankerPort` adapter.
   * Returns `[]` whenever the reranker is disabled, warming up, busy, timed out, or failed
   * so Engine falls back losslessly to Stage-1 ordering.
   */
  function createQueryRerankerPort(signal?: AbortSignal): QueryRerankerPort {
    return {
      async rerank(request: RerankRequest): Promise<readonly RerankResultItem[]> {
        if (!enabled || request.candidates.length <= 1) return [];
        if (state === "unloaded") {
          if (!autoPrepareAttempted) beginLoad();
          return [];
        }
        if (state !== "ready") return [];
        try {
          const docs = request.candidates.map((candidate) => candidate.cardText);
          const scores = await score(request.query, docs, { signal, timeoutMs });
          return blendRerankWithStage1(request.candidates, scores);
        } catch (error) {
          diagnostics.emit({
            time: new Date().toISOString(),
            level: "warn",
            component: "backend",
            event: "backend.reranker.degraded-to-stage1",
            candidateCount: request.candidates.length,
            error,
          });
          return [];
        }
      },
    };
  }

  return {
    enabled,
    candidateWidth,
    status,
    beginLoad,
    load,
    unload,
    score,
    createQueryRerankerPort,
  };
}

export type RerankerService = ReturnType<typeof createRerankerService>;
