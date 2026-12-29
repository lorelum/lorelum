import { z } from "zod";
import { EMBEDDING_MODEL } from "./model";

export const embeddingErrorCodes = [
  "embedding.preparation-expired",
  "embedding.not-configured",
  "embedding.download-unavailable",
  "embedding.download-failed",
  "embedding.download-stalled",
  "embedding.download-range-unsupported",
  "embedding.resource-invalid",
  "embedding.native-resource-invalid",
  "embedding.not-loaded",
  "embedding.busy",
  "embedding.input-invalid",
  "embedding.input-too-long",
  "embedding.deadline-exceeded",
  "embedding.failed",
] as const;
export type EmbeddingErrorCode = (typeof embeddingErrorCodes)[number];
export const resourceFailureSchema = z.strictObject({
  kind: z.enum(["model", "native"]),
  file: z
    .string()
    .regex(
      /^(?:native\/(?:darwin-arm64|linux-x64|win32-x64)\/[A-Za-z0-9_.-]+|model\.gguf(?:\.part)?|(?:embedding|reranker)\.modelPath)$/,
    ),
  check: z.enum(["missing", "invalid", "size-mismatch", "sha256-mismatch", "manifest-mismatch"]),
  expected: z
    .string()
    .regex(/^(?:[a-f0-9]{64}|[0-9]+)$/)
    .optional(),
  actual: z
    .string()
    .regex(/^(?:[a-f0-9]{64}|[0-9]+)$/)
    .optional(),
});
export type ResourceFailure = z.infer<typeof resourceFailureSchema>;
const messages: Record<EmbeddingErrorCode, string> = {
  "embedding.preparation-expired":
    "The local model preparation is no longer available; retry the query.",
  "embedding.download-unavailable":
    "No download source is configured for the fixed model. Configure embedding.download.url or modelPath.",
  "embedding.download-failed":
    "The model download failed. Partial data was retained; load again to resume.",
  "embedding.download-stalled":
    "The model download stopped making progress. Partial data was retained; load again to resume.",
  "embedding.download-range-unsupported":
    "The server cannot resume this partial download. Use a Range-capable mirror; partial data was retained.",
  "embedding.not-configured":
    "Configure embedding.modelPath and restart the backend before loading the model.",
  "embedding.resource-invalid":
    "The fixed embedding model is invalid. Correct the configured model file or cache, then retry `lore model load`.",
  "embedding.native-resource-invalid":
    "The installed native runtime is missing or invalid. Reinstall the matching complete CLI build; reloading the model will not repair it.",
  "embedding.not-loaded": "Load the embedding model before encoding text.",
  "embedding.busy":
    "The embedding model is busy; wait for the current preparation, unload, or encoding operation to finish.",
  "embedding.input-invalid": `Provide one to ${EMBEDDING_MODEL.maxInputs} nonblank texts.`,
  "embedding.input-too-long": "The embedding input exceeds the runtime token limit.",
  "embedding.deadline-exceeded": "The embedding operation exceeded its deadline.",
  "embedding.failed": "The embedding runtime failed; explicitly load it again after cleanup.",
};
export class EmbeddingError extends Error {
  constructor(
    readonly code: EmbeddingErrorCode,
    options?: ErrorOptions,
    readonly resource?: ResourceFailure,
  ) {
    super(resource === undefined ? messages[code] : resourceMessage(code, resource), options);
    this.name = "EmbeddingError";
  }
}

export function isEmbeddingInputError(code: EmbeddingErrorCode): boolean {
  return code === "embedding.input-invalid" || code === "embedding.input-too-long";
}

export function embeddingInputTooLongError(
  tokenCount: number,
  limit: number,
): EmbeddingError | undefined {
  if (
    !Number.isSafeInteger(tokenCount) ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 0xffff_ffff ||
    tokenCount <= limit
  ) {
    return undefined;
  }
  const error = new EmbeddingError("embedding.input-too-long");
  error.message = `The embedding input has ${tokenCount} tokens; the runtime limit is ${limit} tokens.`;
  return error;
}

function resourceMessage(
  code: EmbeddingErrorCode,
  resource: ResourceFailure,
  subjectKind: "embedding" | "reranker" = "embedding",
): string {
  const subject =
    resource.kind === "native"
      ? "Native runtime file"
      : subjectKind === "reranker"
        ? "Fixed reranker model file"
        : "Fixed model file";
  const detail =
    resource.check === "missing"
      ? "is missing"
      : resource.check === "size-mismatch"
        ? `has size ${resource.actual ?? "unknown"}; expected ${resource.expected ?? "unknown"}`
        : resource.check === "sha256-mismatch"
          ? `has SHA-256 ${resource.actual ?? "unknown"}; expected ${resource.expected ?? "unknown"}`
          : resource.check === "manifest-mismatch"
            ? "does not match this CLI build"
            : "failed validation";
  const recovery =
    code === "embedding.native-resource-invalid"
      ? "Reinstall the matching complete CLI build; reloading the model will not repair it."
      : resource.file === "embedding.modelPath" || resource.file === "reranker.modelPath"
        ? `Correct ${resource.file} and retry \`lore model load\`.`
        : subjectKind === "reranker"
          ? "Replace the invalid fixed reranker model file and retry `lore model load`."
          : "Replace the invalid fixed model file and retry `lore model load`.";
  return `${subject} ${resource.file} ${detail}. ${recovery}`;
}

const rerankerMessages: Partial<Record<EmbeddingErrorCode, string>> = {
  "embedding.download-unavailable":
    "No download source is configured for the fixed reranker model. Configure reranker.download.url or reranker.modelPath, or set reranker.enabled: false.",
  "embedding.download-failed":
    "The reranker model download failed. Partial data was retained; run `lore model load` to resume or set reranker.enabled: false.",
  "embedding.download-stalled":
    "The reranker model download stopped making progress. Partial data was retained; run `lore model load` to resume.",
  "embedding.not-configured":
    "Configure reranker.modelPath, enable reranker.download.enabled, or set reranker.enabled: false and restart the backend.",
  "embedding.resource-invalid":
    "The fixed reranker model is invalid. Correct reranker.modelPath or cache, then retry `lore model load`.",
  "embedding.not-loaded": "Load the reranker model before reranking candidates.",
  "embedding.busy":
    "The reranker model is busy; wait for the current preparation, unload, or reranking operation to finish.",
  "embedding.deadline-exceeded": "The reranker operation exceeded its deadline.",
  "embedding.failed": "The reranker runtime failed; explicitly load it again after cleanup.",
};

export function rerankerErrorMessage(code: EmbeddingErrorCode, resource?: ResourceFailure): string {
  if (resource !== undefined) return resourceMessage(code, resource, "reranker");
  return rerankerMessages[code] ?? messages[code];
}

export function createRerankerError(
  code: EmbeddingErrorCode,
  resource?: ResourceFailure,
  options?: ErrorOptions,
): EmbeddingError {
  const error = new EmbeddingError(code, options, resource);
  error.message = rerankerErrorMessage(code, resource);
  return error;
}

export function embeddingFailure(error: unknown): EmbeddingError {
  return error instanceof EmbeddingError
    ? error
    : new EmbeddingError("embedding.failed", { cause: error });
}
