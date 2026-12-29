import { prepareEmbeddingResources, prepareRerankerResources } from "./embedding-resources";
import { createEmbeddingService } from "../modules/embedding/service";
import { createRerankerService } from "../modules/reranker/service";
import { createEmbeddingProcess } from "./embedding-process";
import { createRerankerProcess } from "./reranker-process";
import {
  consumeDaemonLaunch,
  resolveBackendSettings,
  resolveEmbeddingConfig,
  resolveRerankerConfig,
} from "../config";
import { createLocalStore, createQueryService } from "@lorelum/engine";
import { defaultLogDirectory, resolveLoggingSettings } from "@lorelum/config";
import { SinkLogEmitter, TraceDetailLogEmitter } from "@lorelum/log";
import { join } from "node:path";
import { BACKEND_HOST, MAX_BODY_BYTES } from "../protocol/constants";
import { BackendError } from "../protocol/errors";
import { createBackendApp } from "../app";
import { createPracticeHintService } from "../modules/practice-hints/service";
import { createSessionService } from "../modules/sessions/service";
import { createBackendService } from "../modules/backend/service";
import {
  createEmbeddingAdapter,
  createQueryEmbeddingAdapter,
} from "../modules/index/embedding-adapter";
import { ContentAddressedSemanticRuntime } from "../modules/query/content-addressed-semantic-runtime";
import { isSameProcess } from "./process-identity";
import {
  assessRuntimeActivity,
  readActivityRecord,
  removeActivityRecord,
  setRuntimeActivity,
  withActivityLock,
} from "./activity-state";
import { readRecord, removeRecord } from "./runtime-state";
import { createPrivateJsonlSink, type PrivateJsonlSink } from "./private-jsonl-sink";
import type { BuildInfo } from "../protocol/build-provenance";

export async function runBackendDaemon(options: { readonly build: BuildInfo }): Promise<void> {
  const { runtimeDirectory: directory, instanceId, port, logDirectory } = consumeDaemonLaunch();
  // Bounded stdin launch grant ensures a dead starter cannot leave an unpublished daemon.
  const grant = await readGrant();
  const record = await readRecord(directory);
  if (
    !record ||
    grant !== instanceId ||
    record.instanceId !== instanceId ||
    record.pid !== process.pid ||
    record.buildIdentity !== options.build.buildIdentity ||
    !(await isSameProcess(record))
  )
    throw new BackendError("backend.unauthorized");
  const settings = resolveBackendSettings(record.settings);
  // This is a startup security boundary. An unsafe target remains a backend
  // state failure; only I/O after a successful preflight degrades to a
  // disabled diagnostic sink.
  const logging = await resolveLoggingSettings();
  const diagnosticSink = await createPrivateJsonlSink({
    directory: join(logDirectory ?? defaultLogDirectory(), "backend"),
    fileName: "current.jsonl",
  });
  const diagnostics = new TraceDetailLogEmitter(
    logging.effectiveLevel,
    new SinkLogEmitter(diagnosticSink),
  );
  if (logging.kind === "fallback") {
    diagnostics.emit({
      time: new Date().toISOString(),
      level: "warn",
      component: "backend",
      event: "logging.level-fallback",
      context: {
        instanceId,
        cause: logging.cause.kind,
        ...(logging.cause.kind === "config" && logging.cause.error.failure !== undefined
          ? { failure: logging.cause.error.failure }
          : {}),
        fallbackLevel: logging.fallbackLevel,
        effectiveLevel: logging.effectiveLevel,
      },
    });
  }
  const updateActivity = async (
    kind: "daemon-startup" | "model-preparation" | "index-operation",
    active: boolean,
  ): Promise<void> => {
    await withActivityLock(directory, settings.requestTimeoutMs, () =>
      setRuntimeActivity(directory, instanceId, kind, active),
    );
  };
  const embeddingConfig = resolveEmbeddingConfig(record.embedding);
  const rerankerConfig = resolveRerankerConfig(record.reranker);
  let embeddingPreparing = false;
  let rerankerPreparing = false;
  let preparationActivityQueue: Promise<void> = Promise.resolve();
  const updateModelPreparationActivity = (
    source: "embedding" | "reranker",
    active: boolean,
  ): Promise<void> => {
    if (source === "embedding") embeddingPreparing = active;
    else rerankerPreparing = active;
    const combined = embeddingPreparing || rerankerPreparing;
    const next = preparationActivityQueue
      .catch(() => undefined)
      .then(() => updateActivity("model-preparation", combined));
    preparationActivityQueue = next;
    return next;
  };
  const embedding = createEmbeddingService({
    settings,
    diagnostics,
    onPreparationActivityChange: (active) => updateModelPreparationActivity("embedding", active),
    threads: embeddingConfig.threads,
    prepareModel: (signal, progress, preparationDiagnostics) =>
      prepareEmbeddingResources(embeddingConfig, signal, progress, {
        diagnostics: preparationDiagnostics,
      }),
    createRuntime: (prepared, preparationId) =>
      createEmbeddingProcess(
        { ...prepared!, threads: embeddingConfig.threads },
        { diagnostics, ...(preparationId === undefined ? {} : { preparationId }) },
      ),
  });
  const reranker = createRerankerService({
    enabled: rerankerConfig.enabled,
    threads: rerankerConfig.threads,
    timeoutMs: rerankerConfig.timeoutMs,
    settings,
    diagnostics,
    onPreparationActivityChange: (active) => updateModelPreparationActivity("reranker", active),
    prepareModel: (signal, progress, preparationDiagnostics) =>
      prepareRerankerResources(rerankerConfig, signal, progress, {
        diagnostics: preparationDiagnostics,
      }),
    createRuntime: (prepared, preparationId) =>
      createRerankerProcess(
        { ...prepared!, threads: rerankerConfig.threads },
        { diagnostics, ...(preparationId === undefined ? {} : { preparationId }) },
      ),
  });
  let ready = false;
  const backend = createBackendService({
    build: options.build,
    identity: {
      instanceId: record.instanceId,
      buildIdentity: record.buildIdentity,
      protocolVersion: record.protocolVersion,
    },
    secret: record.secret,
    isReady: () => ready,
    modelState: () => embedding.status().state,
    onTryBeginIdleStop: () =>
      withActivityLock(directory, settings.requestTimeoutMs, async () => {
        const activity = await readActivityRecord(directory).catch(() => undefined);
        const assessment = assessRuntimeActivity(activity, instanceId);
        if (assessment.state === "idle")
          await setRuntimeActivity(directory, instanceId, "handoff-stop", true);
        return assessment;
      }),
    onStop: shutdown,
    onStopFailure: (error) => {
      process.exitCode = 1;
      diagnostics.emit({
        time: new Date().toISOString(),
        level: "error",
        component: "backend",
        event: "backend.daemon.stop-failed",
        code: "backend.failed",
        error,
      });
    },
  });
  const store = createLocalStore();
  const model = embedding.status();
  const semanticRuntime = new ContentAddressedSemanticRuntime(
    store,
    { encodingId: model.encodingId, dimensions: model.dimensions },
    createEmbeddingAdapter(embedding),
    createQueryEmbeddingAdapter(embedding),
    embedding,
    (active) => updateActivity("index-operation", active),
    diagnostics,
    reranker,
  );
  const sessions = createSessionService();
  const app = createBackendApp({
    backend,
    embedding,
    reranker,
    port,
    keywordQueryService: createQueryService({ store }),
    semanticRuntime,
    practiceHints: createPracticeHintService({ sessions }),
    diagnostics,
  });
  const signalHandler = () => {
    void backend.stop();
  };
  async function shutdown(): Promise<void> {
    const deadline = Date.now() + settings.shutdownTimeoutMs;
    const force = setTimeout(() => {
      void app.stop(true);
    }, settings.shutdownTimeoutMs);
    try {
      try {
        await semanticRuntime.waitForIdle(deadline);
      } catch (error) {
        // Stop managed native runtimes, then wait for Engine to clean staging and release its writer lock.
        const cleanupDeadline = Date.now() + settings.shutdownTimeoutMs;
        await Promise.all([
          embedding.unload(cleanupDeadline).catch(() => {}),
          reranker.unload(cleanupDeadline).catch(() => {}),
        ]);
        await semanticRuntime.waitForIdle();
        throw error;
      }
      const unloadResults = await Promise.allSettled([
        embedding.unload(deadline),
        reranker.unload(deadline),
      ]);
      const unloadFailure = unloadResults.find(
        (entry): entry is PromiseRejectedResult => entry.status === "rejected",
      );
      if (unloadFailure !== undefined) throw unloadFailure.reason;
      await app.stop(false);
      await removeRecord(directory, instanceId);
      await withActivityLock(directory, settings.requestTimeoutMs, () =>
        removeActivityRecord(directory, instanceId),
      );
      diagnostics.emit({
        time: new Date().toISOString(),
        level: "info",
        component: "backend",
        event: "backend.daemon.stopped",
      });
      await flushDiagnostics(diagnosticSink, deadline);
    } finally {
      clearTimeout(force);
      if (app.server) await app.stop(true);
      process.off("SIGTERM", signalHandler);
      process.off("SIGINT", signalHandler);
    }
  }
  try {
    app.listen({
      hostname: BACKEND_HOST,
      port,
      maxRequestBodySize: MAX_BODY_BYTES,
      idleTimeout: 120,
    });
    process.on("SIGTERM", signalHandler);
    process.on("SIGINT", signalHandler);
    await updateActivity("daemon-startup", false);
    ready = true;
    diagnostics.emit({
      time: new Date().toISOString(),
      level: "info",
      component: "backend",
      event: "backend.daemon.ready",
    });
  } catch (error) {
    await Promise.all([embedding.unload().catch(() => {}), reranker.unload().catch(() => {})]);
    if (app.server) await app.stop(true);
    await withActivityLock(directory, settings.requestTimeoutMs, () =>
      removeActivityRecord(directory, instanceId),
    ).catch(() => undefined);
    diagnostics.emit({
      time: new Date().toISOString(),
      level: "error",
      component: "backend",
      event: "backend.daemon.failed",
      code: "backend.failed",
      error,
    });
    await flushDiagnostics(diagnosticSink, Date.now() + settings.shutdownTimeoutMs);
    throw new BackendError("backend.failed", { cause: error });
  }
}

/** A log flush is valuable, but never allowed to consume the shutdown deadline. */
async function flushDiagnostics(sink: PrivateJsonlSink, deadline: number): Promise<void> {
  const remaining = Math.max(1, deadline - Date.now());
  await Promise.race([sink.close(), Bun.sleep(remaining)]).catch(() => undefined);
}

async function readGrant(): Promise<string> {
  return new Promise((resolve, reject) => {
    let value = "";
    const timer = setTimeout(() => finish(new BackendError("backend.deadline-exceeded")), 5_000);
    const data = (chunk: Buffer) => {
      value += chunk.toString();
      if (value.length > 128) finish(new BackendError("backend.unauthorized"));
    };
    const end = () => finish();
    const failure = () => finish(new BackendError("backend.unauthorized"));
    function finish(error?: Error) {
      clearTimeout(timer);
      process.stdin.off("data", data);
      process.stdin.off("end", end);
      process.stdin.off("error", failure);
      process.stdin.pause();
      if (error) reject(error);
      else resolve(value);
    }
    process.stdin.on("data", data);
    process.stdin.once("end", end);
    process.stdin.once("error", failure);
  });
}
