/* eslint-disable no-await-in-loop -- Model loading polls one shared operation without a transfer deadline. */
import type { QueryRequest, StorageRoot, VectorRetrievalMethodId } from "@lorelum/engine";
import { isTraceId, type TraceId } from "@lorelum/log";
import { randomBytes } from "node:crypto";

import { DEFAULT_BACKEND_SETTINGS } from "../config/model";
import { DEFAULT_RERANKER_SETTINGS } from "../config/reranker";
import { readBoundedJson } from "../http/read-json";
import { createTimeoutSignal } from "../lifecycle/timeout";
import {
  identitySchema,
  type BackendIdentity,
  type BackendStatus,
  type StopResponse,
} from "../modules/backend/model";
import type { ModelPreparation, ModelStatus } from "../modules/embedding/dto";
import {
  createRerankerError,
  EmbeddingError,
  embeddingErrorCodes,
  embeddingInputTooLongError,
} from "../modules/embedding/errors";
import { EMBEDDING_MODEL, ENCODING_ID, type EmbeddingResult } from "../modules/embedding/model";
import type { IndexOperation, IndexStatus, ProjectIndexRequest } from "../modules/index/model";
import type { ReadHint } from "../modules/practice-hints/model";
import type {
  BackendQueryResult,
  ProjectContextTargetRequest,
  QueryMode,
  QueryRanking,
} from "../modules/query/model";
import type { SessionRef } from "../modules/sessions/model";
import {
  BACKEND_ROUTES,
  BACKEND_URL,
  DIAGNOSTIC_LEVEL_HEADER,
  MAX_RESPONSE_BYTES,
  PROTOCOL_VERSION,
  TRACE_ID_HEADER,
} from "../protocol/constants";
import {
  BackendError,
  BackendRemoteError,
  backendErrorCodes,
  backendRemoteErrorCodes,
  errorSchema,
} from "../protocol/errors";
import { constantTimeEqual, identityProof, type InstanceIdentity } from "../protocol/identity";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type BackendQueryRequest = QueryRequest & {
  readonly mode?: QueryMode;
  readonly retrievalMethod?: VectorRetrievalMethodId;
  readonly ranking?: QueryRanking;
  readonly projectContext?: ProjectContextTargetRequest;
  readonly cacheRoot?: string;
  readonly maxWaitMs?: number;
  readonly minCoveragePercent?: number;
};
export interface BackendRequestOptions {
  readonly signal?: AbortSignal | undefined;
  readonly deadline?: number | undefined;
  /** Invocation-scoped local diagnostic correlation; never used for authorization. */
  readonly traceId?: TraceId | undefined;
  /** Authenticated local-only request override; it never changes daemon configuration. */
  readonly diagnosticLevel?: "debug" | undefined;
}

export interface BackendIndexRequestOptions extends BackendRequestOptions {
  readonly projectContext?: ProjectIndexRequest;
  readonly cacheRoot?: string;
  readonly retrievalMethod?: VectorRetrievalMethodId;
}

export interface CreateBackendClientOptions {
  readonly identity: InstanceIdentity;
  readonly secret: string;
  /** Test-only alternate loopback HTTP address. */
  readonly baseUrl?: string;
  /** Timeout for ordinary control and embedding requests. */
  readonly timeoutMs?: number;
  /** Additional timeout headroom for Stage-2 local reranking on semantic queries (0 when disabled). */
  readonly rerankerTimeoutMs?: number;
  /** Timeout budget for unloading the embedding model. */
  readonly shutdownTimeoutMs?: number;
  /** Internal compatibility-test override; released clients always use PROTOCOL_VERSION. */
  readonly protocolVersion?: number;
  /** Applies to every authenticated request created by this client instance. */
  readonly traceId?: TraceId;
  /** Applies to every authenticated request created by this client instance. */
  readonly diagnosticLevel?: "debug";
}

export interface BackendClient {
  identity(options?: BackendRequestOptions): Promise<BackendIdentity>;
  status(): Promise<BackendStatus>;
  stop(): Promise<BackendStatus>;
  stopIfIdle(): Promise<StopResponse>;
  loadModel(options?: { onProgress?: (status: ModelStatus) => void }): Promise<ModelStatus>;
  statusModel(): Promise<ModelStatus>;
  beginModelPreparation(options?: BackendRequestOptions): Promise<ModelPreparation>;
  modelPreparation(
    preparationId: string,
    options?: BackendRequestOptions,
  ): Promise<ModelPreparation>;
  unloadModel(): Promise<ModelStatus>;
  embed(kind: "query" | "document", inputs: readonly string[]): Promise<EmbeddingResult>;
  query(
    root: StorageRoot,
    request: BackendQueryRequest,
    options?: BackendRequestOptions,
  ): Promise<BackendQueryResult>;
  indexStatus(root: StorageRoot, options?: BackendIndexRequestOptions): Promise<IndexStatus>;
  buildIndex(root: StorageRoot, options?: BackendIndexRequestOptions): Promise<IndexOperation>;
  rebuildIndex(root: StorageRoot, options?: BackendIndexRequestOptions): Promise<IndexOperation>;
  indexOperation(operationId: string, options?: BackendRequestOptions): Promise<IndexOperation>;
  recordSuccessfulGet(
    cwd: string,
    hint: ReadHint,
    session?: SessionRef,
    options?: BackendRequestOptions,
  ): Promise<void>;
  readRecentHints(
    hostKey: string,
    sessionId: string,
    options?: BackendRequestOptions,
  ): Promise<ReadHint[]>;
}

function validatedLoopbackUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== "http:" || url.username !== "" || url.password !== "") {
    throw new TypeError("Backend URL must be an unauthenticated HTTP loopback URL");
  }
  if (url.hostname !== "127.0.0.1") {
    throw new TypeError("Backend URL must use a loopback host");
  }
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") {
    throw new TypeError("Backend URL must not include a path, query, or fragment");
  }
  return url;
}

function isTimeout(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && "name" in error && error.name === "TimeoutError"
  );
}

function remoteError(body: unknown, httpStatus: number, trustedServer: boolean): Error | undefined {
  const parsed = errorSchema.safeParse(body);
  if (!parsed.success) return undefined;
  const { code, message, resource } = parsed.data.error;
  if ((backendErrorCodes as readonly string[]).includes(code)) {
    return new BackendError(
      code as (typeof backendErrorCodes)[number],
      trustedServer ? { cause: new Error(`Backend HTTP ${httpStatus}: ${message}`) } : undefined,
    );
  }
  if ((backendRemoteErrorCodes as readonly string[]).includes(code)) {
    return new BackendRemoteError(
      code as (typeof backendRemoteErrorCodes)[number],
      trustedServer ? message : undefined,
    );
  }
  if (code === "embedding.input-too-long") {
    if (trustedServer && httpStatus === 400) {
      // Reconstruct from validated numbers instead of forwarding remote error text.
      const fields =
        /^The embedding input has ([1-9][0-9]*) tokens; the runtime limit is ([1-9][0-9]*) tokens\.$/.exec(
          message,
        );
      if (fields?.[0] === message) {
        const error = embeddingInputTooLongError(Number(fields[1]), Number(fields[2]));
        if (error) return error;
      }
    }
    return new EmbeddingError(code);
  }
  if ((embeddingErrorCodes as readonly string[]).includes(code)) {
    return new EmbeddingError(
      code as (typeof embeddingErrorCodes)[number],
      undefined,
      trustedServer ? resource : undefined,
    );
  }
  return new BackendError("backend.failed", {
    cause: new Error(
      trustedServer
        ? `Backend returned unknown error code "${code}" (HTTP ${httpStatus}): ${message}`
        : `Unverified loopback listener returned HTTP ${httpStatus}`,
    ),
  });
}

function protocolMismatchMessage(
  identity: InstanceIdentity,
  currentProtocolVersion: number,
): string {
  return [
    "The local backend uses an incompatible Lorelum protocol.",
    `CLI Backend protocol: ${currentProtocolVersion}.`,
    `Backend: version unknown, build ${identity.buildIdentity}, Backend protocol ${identity.protocolVersion}.`,
    "Run `lore backend stop --if-idle`; only if stopped, run `lore backend start`, then retry this command.",
    "If deferred, leave it running; do not retry in the background or run `lore backend stop` without explicit user approval.",
  ].join(" ");
}

/** A fetch-only client boundary; it has no runtime dependency on Engine or Elysia. */
export function createBackendClient(options: CreateBackendClientOptions): BackendClient {
  if (options.secret.length === 0) throw new TypeError("Backend secret must not be empty");
  const timeoutMs = options.timeoutMs ?? DEFAULT_BACKEND_SETTINGS.requestTimeoutMs;
  const rerankerTimeoutMs = options.rerankerTimeoutMs ?? DEFAULT_RERANKER_SETTINGS.timeoutMs;
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_BACKEND_SETTINGS.shutdownTimeoutMs;
  const protocolVersion = options.protocolVersion ?? PROTOCOL_VERSION;
  for (const timeout of [timeoutMs, shutdownTimeoutMs]) {
    if (!Number.isInteger(timeout) || timeout < 1)
      throw new TypeError("Timeout must be a positive integer");
  }
  if (!Number.isInteger(rerankerTimeoutMs) || rerankerTimeoutMs < 0)
    throw new TypeError("Reranker timeout must be a non-negative integer");
  if (!Number.isSafeInteger(protocolVersion) || protocolVersion < 1)
    throw new TypeError("Protocol version must be a positive integer");
  if (options.traceId !== undefined && !isTraceId(options.traceId)) {
    throw new TypeError("Trace ID must be a UUID v4.");
  }
  if (options.diagnosticLevel !== undefined && options.diagnosticLevel !== "debug") {
    throw new TypeError("Diagnostic level must be debug when provided.");
  }
  let verifiedIdentity: InstanceIdentity | undefined;
  const baseUrl = validatedLoopbackUrl(options.baseUrl ?? BACKEND_URL);

  const send = async (
    path: string,
    init: RequestInit = {},
    requestTimeoutMs = timeoutMs,
    maxResponseBytes = MAX_RESPONSE_BYTES,
  ): Promise<unknown> => {
    const url = new URL(path, baseUrl);
    const timeout = createTimeoutSignal(requestTimeoutMs, init.signal ?? undefined);
    try {
      const response = await fetch(url, {
        ...init,
        redirect: "error",
        proxy: "",
        signal: timeout.signal,
        headers: { host: baseUrl.host, ...init.headers },
      }).catch((error: unknown) => {
        if (init.signal?.aborted) throw init.signal.reason;
        if (timeout.timedOut() || isTimeout(error)) {
          throw new BackendError("backend.deadline-exceeded", { cause: error });
        }
        throw new BackendError("backend.unavailable", { cause: error });
      });
      const body = await readBoundedJson(response, maxResponseBytes).catch((error: unknown) => {
        if (init.signal?.aborted) throw init.signal.reason;
        throw new BackendError(
          timeout.timedOut() ? "backend.deadline-exceeded" : "backend.failed",
          { cause: error },
        );
      });
      if (!response.ok) {
        throw (
          remoteError(body, response.status, verifiedIdentity !== undefined) ??
          new BackendError("backend.failed", {
            cause: new Error(`Backend HTTP ${response.status} on ${path}`),
          })
        );
      }
      return body;
    } finally {
      timeout.dispose();
    }
  };

  const identify = async (requestOptions: BackendRequestOptions = {}): Promise<BackendIdentity> => {
    const nonce = randomBytes(32).toString("hex");
    const body = await send(
      `${BACKEND_ROUTES.identity}?nonce=${nonce}`,
      { signal: requestOptions.signal ?? null },
      remaining(requestOptions),
    );
    const parsed = identitySchema.safeParse(body);
    if (!parsed.success) {
      throw new BackendError("backend.port-conflict", {
        cause: new Error(`Invalid backend identity payload: ${parsed.error.message}`),
      });
    }
    const { proof, ...identity } = parsed.data;
    if (!constantTimeEqual(proof, identityProof(options.secret, nonce, identity))) {
      throw new BackendError("backend.port-conflict", {
        cause: new Error("Backend identity HMAC proof mismatch"),
      });
    }
    if (
      identity.instanceId !== options.identity.instanceId ||
      identity.buildIdentity !== options.identity.buildIdentity ||
      identity.protocolVersion !== options.identity.protocolVersion
    )
      throw new BackendError("backend.state-invalid", {
        cause: new Error(
          `Backend identity mismatch (instanceId=${identity.instanceId === options.identity.instanceId}, buildIdentity=${identity.buildIdentity === options.identity.buildIdentity}, protocolVersion=${identity.protocolVersion} vs ${options.identity.protocolVersion})`,
        ),
      });
    if (identity.protocolVersion !== protocolVersion)
      throw new BackendError(
        "backend.protocol-mismatch",
        undefined,
        protocolMismatchMessage(identity, protocolVersion),
      );
    verifiedIdentity = identity;
    return parsed.data;
  };

  // One authenticated JSON request path; responses come from the HMAC-verified same-protocol daemon.
  const request = async <T>(
    path: string,
    {
      payload,
      method = "GET",
      timeout = timeoutMs,
      maxResponseBytes = MAX_RESPONSE_BYTES,
      signal,
      deadline,
      traceId: requestTraceId,
      diagnosticLevel: requestDiagnosticLevel,
    }: {
      payload?: unknown;
      method?: "GET" | "POST";
      timeout?: number;
      maxResponseBytes?: number;
      signal?: AbortSignal | undefined;
      deadline?: number | undefined;
      traceId?: TraceId | undefined;
      diagnosticLevel?: "debug" | undefined;
    } = {},
  ): Promise<T> => {
    const budget = { signal, deadline: deadline ?? Date.now() + timeout };
    if (verifiedIdentity === undefined) await identify(budget);
    const traceId = requestTraceId ?? options.traceId;
    const diagnosticLevel = requestDiagnosticLevel ?? options.diagnosticLevel;
    const headers: Record<string, string> = {
      authorization: `Bearer ${options.secret}`,
      ...(traceId === undefined ? {} : { [TRACE_ID_HEADER]: traceId }),
      ...(diagnosticLevel === undefined ? {} : { [DIAGNOSTIC_LEVEL_HEADER]: diagnosticLevel }),
    };
    const init: RequestInit = { method, headers, signal: signal ?? null };
    if (payload !== undefined) {
      init.method = "POST";
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(payload);
    }
    return (await send(path, init, remaining(budget, timeout), maxResponseBytes)) as T;
  };

  function remaining(requestOptions: BackendRequestOptions, upper = timeoutMs) {
    requestOptions.signal?.throwIfAborted();
    const value = Math.min(upper, (requestOptions.deadline ?? Date.now() + upper) - Date.now());
    if (value < 1) throw new BackendError("backend.deadline-exceeded");
    return Math.max(1, Math.ceil(value));
  }

  const assertOwnedStatus = (result: BackendStatus): BackendStatus => {
    if (
      result.state !== "stopped" &&
      (result.instanceId !== options.identity.instanceId ||
        result.buildIdentity !== options.identity.buildIdentity)
    )
      throw new BackendError("backend.state-invalid", {
        cause: new Error(
          `Backend status identity mismatch (expected instanceId=${options.identity.instanceId}, got ${result.instanceId ?? "none"})`,
        ),
      });
    return result;
  };

  const control = async (path: string, method: "GET" | "POST" = "GET"): Promise<BackendStatus> =>
    assertOwnedStatus(await request<BackendStatus>(path, { method }));

  async function modelRequest(
    path: string,
    requestOptions: { payload?: unknown; timeout?: number } = {},
  ): Promise<ModelStatus> {
    const result = await request<ModelStatus>(path, requestOptions);
    if (result.encodingId !== ENCODING_ID) throw new BackendError("backend.incompatible");
    return result;
  }

  async function preparationRequest(
    path: string,
    requestOptions: BackendRequestOptions & { payload?: unknown } = {},
  ): Promise<ModelPreparation> {
    const result = await request<ModelPreparation>(path, requestOptions);
    if (result.status.encodingId !== ENCODING_ID) throw new BackendError("backend.incompatible");
    return result;
  }

  function indexMutation(
    route: string,
    root: StorageRoot,
    requestOptions?: BackendIndexRequestOptions,
  ): Promise<IndexOperation> {
    const payload = {
      storageRoot: root.rootPath,
      ...(requestOptions?.retrievalMethod === undefined
        ? {}
        : { retrievalMethod: requestOptions.retrievalMethod }),
      ...(requestOptions?.projectContext !== undefined
        ? { projectContext: requestOptions.projectContext }
        : requestOptions?.cacheRoot === undefined
          ? {}
          : { cacheRoot: requestOptions.cacheRoot }),
    };
    return request<IndexOperation>(route, { payload, ...requestOptions });
  }

  return {
    identity: identify,
    status: () => control(BACKEND_ROUTES.status),
    stop: () => control(BACKEND_ROUTES.stop, "POST"),
    async stopIfIdle() {
      const result = await request<StopResponse>(BACKEND_ROUTES.stop, {
        payload: { ifIdle: true },
      });
      return result.state === "deferred" ? result : assertOwnedStatus(result);
    },
    async loadModel({ onProgress } = {}) {
      let result = await modelRequest(BACKEND_ROUTES.modelLoad, { payload: {} });
      // Explicit load admits retries; automatic admission only joins/starts a nonfailed task.
      const preparation =
        result.state === "loading"
          ? await preparationRequest(BACKEND_ROUTES.modelPrepare, { payload: {} })
          : undefined;
      if (preparation) result = preparation.status;
      // Loading may include hours of useful transfer. Only each HTTP call has a deadline.
      while (result.state === "loading") {
        onProgress?.(result);
        await Bun.sleep(250);
        if (!preparation) throw new BackendError("backend.failed");
        const observed = await preparationRequest(
          BACKEND_ROUTES.modelPreparation.replace(":preparationId", preparation.preparationId),
        );
        if (observed.preparationId !== preparation.preparationId)
          throw new EmbeddingError("embedding.preparation-expired");
        result = observed.status;
      }
      if (result.state === "failed")
        throw new EmbeddingError(result.error ?? "embedding.failed", undefined, result.resource);
      if (result.state !== "ready") throw new EmbeddingError("embedding.not-loaded");
      // `/model/preparation/:id` returns embedding-only status; refresh combined status so
      // an enabled reranker triggered by `/model/load` is observed to completion.
      if (preparation !== undefined && result.reranker === undefined) {
        result = await modelRequest(BACKEND_ROUTES.modelStatus);
        if (result.state === "failed")
          throw new EmbeddingError(result.error ?? "embedding.failed", undefined, result.resource);
        if (result.state !== "ready") throw new EmbeddingError("embedding.not-loaded");
      }
      while (result.reranker?.enabled && result.reranker.state === "loading") {
        onProgress?.(result);
        await Bun.sleep(250);
        result = await modelRequest(BACKEND_ROUTES.modelStatus);
        if (result.state === "failed")
          throw new EmbeddingError(result.error ?? "embedding.failed", undefined, result.resource);
        if (result.state !== "ready") throw new EmbeddingError("embedding.not-loaded");
      }
      if (result.reranker?.enabled) {
        if (result.reranker.state === "failed") {
          throw createRerankerError(
            result.reranker.error ?? "embedding.failed",
            result.reranker.resource,
          );
        }
        if (result.reranker.state !== "ready") {
          throw createRerankerError("embedding.not-loaded");
        }
      }
      return result;
    },
    statusModel: () => modelRequest(BACKEND_ROUTES.modelStatus),
    beginModelPreparation: (requestOptions) =>
      preparationRequest(BACKEND_ROUTES.modelPrepare, { payload: {}, ...requestOptions }),
    async modelPreparation(preparationId, requestOptions) {
      if (!UUID_RE.test(preparationId)) throw new BackendError("backend.invalid-request");
      const result = await preparationRequest(
        BACKEND_ROUTES.modelPreparation.replace(":preparationId", preparationId),
        requestOptions,
      );
      if (result.preparationId !== preparationId)
        throw new EmbeddingError("embedding.preparation-expired");
      return result;
    },
    unloadModel: () =>
      modelRequest(BACKEND_ROUTES.modelUnload, { payload: {}, timeout: shutdownTimeoutMs }),
    async embed(kind, inputs) {
      if (
        inputs.length === 0 ||
        inputs.length > EMBEDDING_MODEL.maxInputs ||
        inputs.some((text) => text.trim().length === 0)
      ) {
        throw new EmbeddingError("embedding.input-invalid");
      }
      const batchTimeout =
        kind === "document" && inputs.length > 1
          ? Math.max(timeoutMs, Math.min(120_000, inputs.length * 1_500))
          : timeoutMs;
      const result = await request<EmbeddingResult>(BACKEND_ROUTES.embeddings, {
        payload: { kind, inputs },
        timeout: batchTimeout,
        maxResponseBytes: Math.max(MAX_RESPONSE_BYTES, 1024 * 1024),
      });
      if (result.vectors.length !== inputs.length || result.encodingId !== ENCODING_ID)
        throw new BackendError("backend.failed", {
          cause: new Error(
            `Backend embedding response mismatch: vectors=${result.vectors.length} (expected ${inputs.length}), encodingId=${result.encodingId} (expected ${ENCODING_ID})`,
          ),
        });
      return result;
    },
    query: (root, query, requestOptions) => {
      const semanticBudgetMs =
        query.mode === "keyword" || requestOptions?.deadline !== undefined
          ? undefined
          : timeoutMs +
            Math.max(0, query.maxWaitMs ?? 0) +
            (query.ranking === "vector" ? 0 : rerankerTimeoutMs);
      return request<BackendQueryResult>(BACKEND_ROUTES.query, {
        payload: { storageRoot: root.rootPath, query },
        ...(semanticBudgetMs === undefined ? {} : { timeout: semanticBudgetMs }),
        ...requestOptions,
      });
    },
    indexStatus(root, requestOptions) {
      const search = new URLSearchParams({ storageRoot: root.rootPath });
      if (requestOptions?.retrievalMethod !== undefined) {
        search.set("retrievalMethod", requestOptions.retrievalMethod);
      }
      if (requestOptions?.projectContext !== undefined) {
        if (requestOptions.projectContext.projectRoot !== undefined) {
          search.set("projectRoot", requestOptions.projectContext.projectRoot);
        }
        if (requestOptions.projectContext.startDirectory !== undefined) {
          search.set("projectStartDirectory", requestOptions.projectContext.startDirectory);
        }
        search.set("cacheRoot", requestOptions.projectContext.cacheRoot);
      } else if (requestOptions?.cacheRoot !== undefined) {
        search.set("cacheRoot", requestOptions.cacheRoot);
      }
      return request<IndexStatus>(
        `${BACKEND_ROUTES.indexStatus}?${search.toString()}`,
        requestOptions,
      );
    },
    buildIndex: (root, requestOptions) =>
      indexMutation(BACKEND_ROUTES.indexBuild, root, requestOptions),
    rebuildIndex: (root, requestOptions) =>
      indexMutation(BACKEND_ROUTES.indexRebuild, root, requestOptions),
    indexOperation(operationId, requestOptions) {
      if (!UUID_RE.test(operationId)) {
        return Promise.reject(new BackendError("backend.invalid-request"));
      }
      return request<IndexOperation>(
        BACKEND_ROUTES.indexOperation.replace(":operationId", operationId),
        requestOptions,
      );
    },
    async recordSuccessfulGet(cwd, hint, session, requestOptions) {
      await request<{ readonly ok: true }>(BACKEND_ROUTES.practiceHintReads, {
        payload: { cwd, hint, ...(session === undefined ? {} : { session }) },
        ...requestOptions,
      });
    },
    readRecentHints(hostKey, sessionId, requestOptions) {
      const search = new URLSearchParams({ hostKey, sessionId });
      return request<ReadHint[]>(
        `${BACKEND_ROUTES.practiceHintSessions}?${search.toString()}`,
        requestOptions,
      );
    },
  };
}
