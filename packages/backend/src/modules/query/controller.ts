import {
  InvalidQueryRequestError,
  KeywordIndexError,
  KeywordIndexUnavailableError,
  SemanticEmbeddingError,
  SemanticIndexError,
  SemanticIndexIncompatibleError,
  SemanticIndexNotReadyError,
  SemanticIndexQueryError,
  StoreBusyError,
  StoreRecoveryRequiredError,
  type QueryResult,
  type QueryService,
} from "@lorelum/engine";
import { noopEmitter, withDiagnosticLevel, type LogEmitter } from "@lorelum/log";
import { Elysia, status } from "elysia";
import { randomUUID } from "node:crypto";
import {
  reject,
  requestDiagnosticLevel,
  requestTraceId,
  requireJson,
} from "../../plugins/local-auth";
import { BACKEND_ROUTES } from "../../protocol/constants";
import { BackendRemoteError, backendErrorBody } from "../../protocol/errors";
import { resolveRequestedQueryRanking } from "../../protocol/retrieval-method";
import { EmbeddingError, type ResourceFailure } from "../embedding/errors";
import {
  resolveSemanticTargetRequest,
  type ContentAddressedSemanticQueryResult,
  type ContentAddressedSemanticRuntimePort,
} from "./content-addressed-semantic-runtime";
import { queryRequestSchema, type BackendQueryResult } from "./model";

export interface QueryControllerServices {
  readonly keywordQueryService: QueryService;
  readonly semanticRuntime: ContentAddressedSemanticRuntimePort;
}

/** The controller selects the Engine use case; it does not implement retrieval rules. */
export function queryController(
  services: QueryControllerServices,
  available: () => boolean,
  diagnostics: LogEmitter = noopEmitter,
) {
  return new Elysia({ normalize: false })
    .onBeforeHandle(({ request }) => {
      if (!available()) return reject(503, "backend.busy");
      return requireJson(request);
    })
    .post(
      BACKEND_ROUTES.query,
      async ({ body, request }) => {
        const traceId = requestTraceId(request);
        const diagnosticLevel = requestDiagnosticLevel(request);
        const requestDiagnostics = withDiagnosticLevel(diagnostics, diagnosticLevel);
        const requestId = randomUUID();
        const startedAt = Date.now();
        if (traceId !== undefined) {
          requestDiagnostics.emit({
            time: new Date().toISOString(),
            level: "info",
            component: "backend",
            event: "backend.request.started",
            traceId,
            requestId,
            route: "query",
            query: body.query.text,
          });
          requestDiagnostics.emit({
            time: new Date().toISOString(),
            level: "info",
            component: "backend",
            event: "trace.request.accepted",
            traceId,
            requestId,
          });
        }
        try {
          const query = {
            text: body.query.text,
            ...(body.query.limit === undefined ? {} : { limit: body.query.limit }),
          };
          const result =
            body.query.mode === "keyword"
              ? await services.keywordQueryService.query(
                  { rootPath: body.storageRoot },
                  query,
                  traceId === undefined ? undefined : { emitter: requestDiagnostics, traceId },
                )
              : await services.semanticRuntime.query(
                  { rootPath: body.storageRoot },
                  resolveSemanticTargetRequest(body.query),
                  query,
                  {
                    ranking: resolveRequestedQueryRanking(body.query),
                    maxWaitMs: body.query.maxWaitMs ?? 3_000,
                    minCoveragePercent: body.query.minCoveragePercent ?? 0,
                    signal: request.signal,
                  },
                  { traceId, requestId, diagnosticLevel },
                );
          const response = toResponse(result);
          if (traceId !== undefined) {
            const operationId = "operationId" in response ? response.operationId : undefined;
            const preparationId = "preparationId" in response ? response.preparationId : undefined;
            if (operationId !== undefined) {
              requestDiagnostics.emit({
                time: new Date().toISOString(),
                level: "info",
                component: "backend",
                event: "trace.operation.accepted",
                traceId,
                requestId,
                operationId,
              });
            }
            requestDiagnostics.emit({
              time: new Date().toISOString(),
              level: "info",
              component: "backend",
              event: "backend.request.completed",
              traceId,
              requestId,
              route: "query",
              method: "POST",
              status: 200,
              ...(operationId === undefined ? {} : { operationId }),
              ...(preparationId === undefined ? {} : { preparationId }),
              durationMs: Date.now() - startedAt,
            });
          }
          return response;
        } catch (error) {
          const failure = classifyQueryFailure(error, body.query.mode !== "keyword");
          const rawError = rawErrorEvidence(error);
          if (traceId !== undefined || failure.status >= 500) {
            requestDiagnostics.emit({
              time: new Date().toISOString(),
              level: "error",
              component: "backend",
              event: "backend.request.failed",
              ...(traceId === undefined ? {} : { traceId }),
              requestId,
              route: "query",
              method: "POST",
              status: failure.status,
              durationMs: Date.now() - startedAt,
              code: failure.code,
              ...(rawError === undefined ? {} : { rawError }),
              error,
            });
          }
          return status(failure.status, failure.body);
        }
      },
      { body: queryRequestSchema },
    );
}

interface ClassifiedFailure {
  readonly status: number;
  readonly code: string;
  readonly body: {
    readonly error: {
      readonly code: string;
      readonly message: string;
      readonly resource?: ResourceFailure | undefined;
    };
  };
}

function classifyQueryFailure(error: unknown, semantic: boolean): ClassifiedFailure {
  if (
    error instanceof InvalidQueryRequestError ||
    (error instanceof BackendRemoteError && error.code === "usage.invalid")
  ) {
    return {
      status: 400,
      code: "usage.invalid",
      body: { error: { code: "usage.invalid", message: "The command invocation is invalid." } },
    };
  }
  if (error instanceof KeywordIndexError) {
    const unavailable = error instanceof KeywordIndexUnavailableError;
    const code = unavailable ? "query.unavailable" : "query.failed";
    const reason = unavailable ? "Keyword query is unavailable." : "Keyword query failed.";
    return {
      status: unavailable ? 503 : 500,
      code,
      body: {
        error: {
          code,
          message: semantic
            ? `${reason} Retry with --mode multi-view-vector for pure vector results.`
            : reason,
        },
      },
    };
  }
  if (error instanceof SemanticIndexNotReadyError) {
    return {
      status: 503,
      code: "semantic.index-not-ready",
      body: {
        error: { code: "semantic.index-not-ready", message: "Build the semantic index first." },
      },
    };
  }
  if (error instanceof SemanticIndexIncompatibleError) {
    return {
      status: 503,
      code: "semantic.index-incompatible",
      body: {
        error: {
          code: "semantic.index-incompatible",
          message: "The semantic index is incompatible.",
        },
      },
    };
  }
  if (error instanceof SemanticEmbeddingError) {
    return {
      status: 503,
      code: "semantic.embedding-failed",
      body: {
        error: {
          code: "semantic.embedding-failed",
          message: "Semantic query embedding failed.",
        },
      },
    };
  }
  if (error instanceof SemanticIndexQueryError || error instanceof SemanticIndexError) {
    return {
      status: 500,
      code: "semantic.index-failed",
      body: {
        error: {
          code: "semantic.index-failed",
          message: "The semantic index could not answer the query.",
        },
      },
    };
  }
  if (error instanceof EmbeddingError) {
    return {
      status: error.code === "embedding.input-too-long" ? 400 : 503,
      code: error.code,
      body: {
        error: {
          code: error.code,
          message: error.message,
          ...(error.resource === undefined ? {} : { resource: error.resource }),
        },
      },
    };
  }
  if (error instanceof StoreBusyError) {
    return {
      status: 503,
      code: "store.busy",
      body: { error: { code: "store.busy", message: "The local Pack store is busy." } },
    };
  }
  if (error instanceof StoreRecoveryRequiredError) {
    return {
      status: 503,
      code: "store.recovery-required",
      body: {
        error: {
          code: "store.recovery-required",
          message: "The local Pack store requires recovery.",
        },
      },
    };
  }
  return {
    status: 500,
    code: "backend.failed",
    body: backendErrorBody("backend.failed"),
  };
}

function rawErrorEvidence(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const value = `${error.name}: ${error.message}`;
  return /\b(?:authorization|cookie)\s*[:=]|\bbearer\s+\S+|-----BEGIN(?: [A-Z]+)? PRIVATE KEY-----/i.test(
    value,
  )
    ? undefined
    : value;
}

function toResponse(result: QueryResult | ContentAddressedSemanticQueryResult): BackendQueryResult {
  if ("state" in result) return result;
  if (result.mode === "keyword") {
    return {
      mode: "keyword",
      ...(result.emptyReason === undefined ? {} : { emptyReason: result.emptyReason }),
      results: result.results as BackendQueryResult & { mode: "keyword" } extends {
        results: infer R;
      }
        ? R
        : never,
    };
  }
  return {
    mode: "semantic",
    profileId: result.profileId,
    coverage: result.coverage,
    ranking: result.ranking,
    ...(result.emptyReason === undefined ? {} : { emptyReason: result.emptyReason }),
    ...("indexedPracticeCount" in result
      ? {
          indexedPracticeCount: result.indexedPracticeCount,
          totalPracticeCount: result.totalPracticeCount,
          operationId: result.operationId,
        }
      : {}),
    ...("context" in result && result.context !== undefined ? { context: result.context } : {}),
    results: result.results as BackendQueryResult & { mode: "semantic" } extends {
      results: infer R;
    }
      ? R
      : never,
  };
}
