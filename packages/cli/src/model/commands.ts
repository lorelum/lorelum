import { createModelProgressReporter } from "./progress";
import type { OutputWriter } from "../output/protocol";
import { backendCliError } from "../backend/error";
import { frameworkErrorCodes } from "../runtime/errors";
import type { BackendClient } from "@lorelum/backend/client";
import {
  BackendError,
  backendErrorCodes,
  embeddingErrorCodes,
  EmbeddingError,
  modelStatusSchema,
  rerankerErrorMessage,
  rerankerStatusSchema,
  type ModelStatus,
} from "@lorelum/backend/protocol";
import type { JsonSchema, JsonValue } from "../output/protocol";
import type { CommandDefinition } from "../registry";
import type { TraceId } from "@lorelum/log";

export interface ModelCommandServices {
  readonly createClient: (traceId?: TraceId, debug?: boolean) => Promise<BackendClient>;
  readonly progressWriter?: OutputWriter;
}

const modelStatusResultSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["state", "encodingId", "device", "dimensions", "threads"],
  properties: {
    state: { enum: modelStatusSchema.shape.state.options },
    encodingId: { type: "string" },
    threads: { type: "integer" },
    message: { type: "string" },
    resource: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "file", "check"],
      properties: {
        kind: { enum: ["model", "native"] },
        file: { type: "string" },
        check: {
          enum: ["missing", "invalid", "size-mismatch", "sha256-mismatch", "manifest-mismatch"],
        },
        expected: { type: "string" },
        actual: { type: "string" },
      },
    },
    progress: {
      type: "object",
      additionalProperties: false,
      required: ["phase"],
      properties: {
        phase: { enum: ["resolving", "downloading", "verifying", "starting"] },
        downloadedBytes: { type: "integer" },
        totalBytes: { type: "integer" },
        attempt: { type: "integer" },
      },
    },
    device: { enum: modelStatusSchema.shape.device.options },
    dimensions: { const: modelStatusSchema.shape.dimensions.value },
    error: { enum: embeddingErrorCodes },
    reranker: {
      type: "object",
      additionalProperties: false,
      required: ["enabled", "state", "device", "threads"],
      properties: {
        enabled: { type: "boolean" },
        state: { enum: rerankerStatusSchema.shape.state.options },
        device: { enum: rerankerStatusSchema.shape.device.options },
        threads: { type: "integer" },
        progress: {
          type: "object",
          additionalProperties: false,
          required: ["phase"],
          properties: {
            phase: { enum: ["resolving", "downloading", "verifying", "starting"] },
            downloadedBytes: { type: "integer" },
            totalBytes: { type: "integer" },
            attempt: { type: "integer" },
          },
        },
        error: { enum: embeddingErrorCodes },
        message: { type: "string" },
        resource: {
          type: "object",
          additionalProperties: false,
          required: ["kind", "file", "check"],
          properties: {
            kind: { enum: ["model", "native"] },
            file: { type: "string" },
            check: {
              enum: ["missing", "invalid", "size-mismatch", "sha256-mismatch", "manifest-mismatch"],
            },
            expected: { type: "string" },
            actual: { type: "string" },
          },
        },
      },
    },
  },
};

function toResult(status: ModelStatus): JsonValue {
  const message =
    status.error === undefined
      ? undefined
      : new EmbeddingError(status.error, undefined, status.resource).message;
  const rerankerMessage =
    status.reranker?.error === undefined
      ? undefined
      : rerankerErrorMessage(status.reranker.error, status.reranker.resource);
  return {
    state: status.state,
    encodingId: status.encodingId,
    device: status.device,
    dimensions: status.dimensions,
    threads: status.threads,
    ...(status.progress ? { progress: status.progress } : {}),
    ...(status.error === undefined ? {} : { error: status.error }),
    ...(message === undefined ? {} : { message }),
    ...(status.resource === undefined ? {} : { resource: status.resource }),
    ...(status.reranker === undefined
      ? {}
      : {
          reranker: {
            enabled: status.reranker.enabled,
            state: status.reranker.state,
            device: status.reranker.device,
            threads: status.reranker.threads,
            ...(status.reranker.progress ? { progress: status.reranker.progress } : {}),
            ...(status.reranker.error === undefined ? {} : { error: status.reranker.error }),
            ...(rerankerMessage === undefined ? {} : { message: rerankerMessage }),
            ...(status.reranker.resource === undefined
              ? {}
              : { resource: status.reranker.resource }),
          },
        }),
  };
}

export function createModelCommands(services: ModelCommandServices): readonly CommandDefinition[] {
  return (
    [
      ["load", "loadModel", "Load the configured embedding model."],
      ["status", "statusModel", "Report embedding model status without loading it."],
      ["unload", "unloadModel", "Unload the embedding model."],
    ] as const
  ).map(([name, operation, summary]) => ({
    name: `model.${name}`,
    summary,
    positionals: [],
    options: [],
    resultSchema: modelStatusResultSchema,
    errorCodes: [...frameworkErrorCodes, ...backendErrorCodes, ...embeddingErrorCodes],
    exitCodes: [0, 2],
    async handler(invocation) {
      try {
        const client = await services.createClient(
          invocation.traceId,
          invocation.options.debug === true,
        );
        return {
          data: toResult(
            operation === "loadModel"
              ? await client.loadModel({
                  onProgress: createModelProgressReporter(
                    services.progressWriter ?? process.stderr,
                  ),
                })
              : await client[operation](),
          ),
        };
      } catch (error) {
        if (error instanceof BackendError || error instanceof EmbeddingError)
          throw await backendCliError(error);
        throw error;
      }
    },
  }));
}
