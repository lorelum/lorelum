import {
  StoreBusyError,
  StoreRecoveryRequiredError,
  defaultQueryArtifactCacheRoot,
} from "@lorelum/engine";
import { noopEmitter, withDiagnosticLevel, type LogEmitter, type TraceId } from "@lorelum/log";
import { Elysia, status } from "elysia";
import { randomUUID } from "node:crypto";
import {
  reject,
  requestDiagnosticLevel,
  requestTraceId,
  requireJson,
} from "../../plugins/local-auth";
import { BACKEND_ROUTES } from "../../protocol/constants";
import { BackendError, BackendRemoteError, backendErrorBody } from "../../protocol/errors";
import { resolveRequestedRetrievalMethod } from "../../protocol/retrieval-method";
import { EmbeddingError, isEmbeddingInputError, type ResourceFailure } from "../embedding/errors";
import {
  resolveSemanticTargetRequest,
  type ContentAddressedSemanticRuntimePort,
  type ContentAddressedTargetRequest,
} from "../query/content-addressed-semantic-runtime";
import {
  indexMutationSchema,
  indexOperationParamsSchema,
  indexStatusQuerySchema,
  type IndexOperation,
} from "./model";

/** HTTP/authentication adapter for a Backend-hosted Engine semantic index service. */
export function indexController(
  runtime: ContentAddressedSemanticRuntimePort,
  available: () => boolean,
  diagnostics: LogEmitter = noopEmitter,
) {
  return new Elysia({ normalize: false })
    .onBeforeHandle(({ request }) => {
      if (!available()) return reject(503, "backend.busy");
      if (request.method === "POST") return requireJson(request);
    })
    .get(
      BACKEND_ROUTES.indexStatus,
      async ({ query, request }) => {
        try {
          return await runtime.indexStatus({ rootPath: query.storageRoot }, targetForStatus(query));
        } catch (error) {
          const traceId = requestTraceId(request);
          const failure = classifyIndexFailure(error);
          withDiagnosticLevel(diagnostics, requestDiagnosticLevel(request)).emit({
            time: new Date().toISOString(),
            level: "error",
            component: "backend",
            event: "backend.request.failed",
            ...(traceId === undefined ? {} : { traceId }),
            route: "index",
            method: "GET",
            status: failure.status,
            code: failure.code,
            error,
          });
          return status(failure.status, failure.body);
        }
      },
      { query: indexStatusQuerySchema },
    )
    .post(
      BACKEND_ROUTES.indexBuild,
      ({ body, request }) => handleIndexMutation(runtime, "build", diagnostics, body, request),
      { body: indexMutationSchema },
    )
    .post(
      BACKEND_ROUTES.indexRebuild,
      ({ body, request }) => handleIndexMutation(runtime, "rebuild", diagnostics, body, request),
      { body: indexMutationSchema },
    )
    .get(
      BACKEND_ROUTES.indexOperation,
      async ({ params }) => {
        const operation = await runtime.indexOperation(params.operationId);
        return operation === undefined
          ? status(410, backendErrorBody("backend.operation-expired"))
          : operation;
      },
      { params: indexOperationParamsSchema },
    );
}

type IndexMutationMethod = "build" | "rebuild";
type IndexMutationBody = Parameters<typeof resolveSemanticTargetRequest>[0] & {
  readonly storageRoot: string;
};

async function handleIndexMutation(
  runtime: ContentAddressedSemanticRuntimePort,
  mutation: IndexMutationMethod,
  diagnostics: LogEmitter,
  body: IndexMutationBody,
  request: Request,
) {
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
      route: "index",
      method: "POST",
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
    const operation = await runtime[mutation](
      { rootPath: body.storageRoot },
      resolveSemanticTargetRequest(body),
      { traceId, requestId, diagnosticLevel },
    );
    if (traceId !== undefined) {
      recordIndexMutationAccepted(requestDiagnostics, traceId, requestId, operation, startedAt);
    }
    return status(202, operation);
  } catch (error) {
    const failure = classifyIndexFailure(error);
    requestDiagnostics.emit({
      time: new Date().toISOString(),
      level: "error",
      component: "backend",
      event: "backend.request.failed",
      ...(traceId === undefined ? {} : { traceId }),
      requestId,
      route: "index",
      method: "POST",
      status: failure.status,
      durationMs: Date.now() - startedAt,
      code: failure.code,
      error,
    });
    return status(failure.status, failure.body);
  }
}

function recordIndexMutationAccepted(
  diagnostics: LogEmitter,
  traceId: TraceId,
  requestId: string,
  operation: IndexOperation,
  startedAt: number,
): void {
  const preparation =
    operation.state === "preparing" ? { preparationId: operation.preparationId } : {};
  diagnostics.emit({
    time: new Date().toISOString(),
    level: "info",
    component: "backend",
    event: "trace.operation.accepted",
    traceId,
    requestId,
    operationId: operation.operationId,
    ...preparation,
  });
  diagnostics.emit({
    time: new Date().toISOString(),
    level: "info",
    component: "backend",
    event: "backend.request.completed",
    traceId,
    requestId,
    route: "index",
    method: "POST",
    status: 202,
    operationId: operation.operationId,
    ...preparation,
    durationMs: Date.now() - startedAt,
  });
}

function targetForStatus(input: {
  readonly retrievalMethod?: unknown;
  readonly cacheRoot?: string | undefined;
  readonly projectRoot?: string | undefined;
  readonly projectStartDirectory?: string | undefined;
}): ContentAddressedTargetRequest {
  const retrievalMethod = resolveRequestedRetrievalMethod(input.retrievalMethod);
  const cacheRoot = input.cacheRoot ?? defaultQueryArtifactCacheRoot();
  if (input.projectRoot !== undefined || input.projectStartDirectory !== undefined) {
    return {
      kind: "project",
      retrievalMethod,
      cacheRoot,
      ...(input.projectRoot === undefined ? {} : { projectRoot: input.projectRoot }),
      ...(input.projectStartDirectory === undefined
        ? {}
        : { startDirectory: input.projectStartDirectory }),
    };
  }
  return { kind: "store", cacheRoot, retrievalMethod };
}

interface ClassifiedIndexFailure {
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

function classifyIndexFailure(error: unknown): ClassifiedIndexFailure {
  if (error instanceof BackendRemoteError && error.code === "usage.invalid") {
    return {
      status: 400,
      code: error.code,
      body: { error: { code: error.code, message: "The command invocation is invalid." } },
    };
  }
  if (error instanceof EmbeddingError) {
    return {
      status: isEmbeddingInputError(error.code) ? 400 : 503,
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
  const code = error instanceof BackendError ? error.code : "backend.failed";
  return { status: 503, code, body: backendErrorBody(code) };
}
