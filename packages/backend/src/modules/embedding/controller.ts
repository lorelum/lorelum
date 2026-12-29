import { Elysia, status } from "elysia";
import { BACKEND_ROUTES } from "../../protocol/constants";
import {
  reject,
  requestDiagnosticLevel,
  requestTraceId,
  requireJson,
} from "../../plugins/local-auth";
import {
  embeddingRequestSchema,
  emptyModelRequestSchema,
  modelPreparationParamsSchema,
} from "./dto";
import { EmbeddingError, isEmbeddingInputError } from "./errors";
import type { EmbeddingService } from "./service";
import type { RerankerService } from "../reranker/service";

const modelMutation = { body: emptyModelRequestSchema };

export function embeddingController(
  service: EmbeddingService,
  available: () => boolean,
  reranker?: RerankerService,
) {
  const withReranker = <T extends object>(base: T) =>
    reranker === undefined ? base : { ...base, reranker: reranker.status() };
  return new Elysia({ normalize: false })
    .onBeforeHandle(({ request }) => {
      if (!available()) return reject(503, "backend.busy");
      if (request.method === "POST") return requireJson(request);
    })
    .get(BACKEND_ROUTES.modelStatus, () => withReranker(service.status()))
    .post(
      BACKEND_ROUTES.modelLoad,
      ({ request }) =>
        invoke(async () => {
          const result = service.beginLoad(preparationDiagnosticContext(request));
          if (reranker?.enabled) reranker.beginLoad();
          const combined = withReranker(result);
          const ready =
            result.state === "ready" &&
            (!reranker?.enabled || reranker.status().state !== "loading");
          return status(ready ? 200 : 202, combined);
        }),
      modelMutation,
    )
    .post(
      BACKEND_ROUTES.modelUnload,
      () =>
        invoke(async () => {
          const [unloaded] = await Promise.all([service.unload(), reranker?.unload()]);
          return withReranker(unloaded);
        }),
      modelMutation,
    )
    .post(
      BACKEND_ROUTES.modelPrepare,
      ({ request }) =>
        invoke(async () => {
          const result = service.beginModelPreparation(preparationDiagnosticContext(request));
          return status(result.status.state === "ready" ? 200 : 202, result);
        }),
      modelMutation,
    )
    .get(
      BACKEND_ROUTES.modelPreparation,
      ({ params }) => invoke(async () => service.modelPreparation(params.preparationId)),
      { params: modelPreparationParamsSchema },
    )
    .post(
      BACKEND_ROUTES.embeddings,
      ({ body, request }) =>
        invoke(() => service.embed(body.kind, body.inputs, { signal: request.signal })),
      { body: embeddingRequestSchema },
    );
}

function preparationDiagnosticContext(request: Request) {
  return {
    traceId: requestTraceId(request),
    diagnosticLevel: requestDiagnosticLevel(request),
  };
}

async function invoke<T>(operation: () => Promise<T>) {
  try {
    return await operation();
  } catch (error) {
    if (!(error instanceof EmbeddingError)) throw error;
    const code = error.code;
    const httpStatus = isEmbeddingInputError(code) ? 400 : 503;
    return status(httpStatus, {
      error: {
        code,
        message: error.message,
        ...(error.resource === undefined ? {} : { resource: error.resource }),
      },
    });
  }
}
