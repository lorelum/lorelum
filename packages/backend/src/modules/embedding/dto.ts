import { z } from "zod";
import { EMBEDDING_MODEL, modelDevices, modelStates } from "./model";
import { rerankerStates } from "../reranker/model";
import { embeddingErrorCodes, resourceFailureSchema } from "./errors";

export const emptyModelRequestSchema = z.strictObject({});
export const modelProgressSchema = z.strictObject({
  phase: z.enum(["resolving", "downloading", "verifying", "starting"]),
  downloadedBytes: z.int().nonnegative().optional(),
  totalBytes: z.int().positive().optional(),
  attempt: z.int().positive().optional(),
});
export type ModelProgress = z.infer<typeof modelProgressSchema>;
export const rerankerStatusSchema = z.strictObject({
  enabled: z.boolean(),
  state: z.enum(rerankerStates),
  device: z.enum(modelDevices),
  threads: z.int().min(1).max(64),
  progress: modelProgressSchema.optional(),
  error: z.enum(embeddingErrorCodes).optional(),
  resource: resourceFailureSchema.optional(),
});
export type RerankerStatus = z.infer<typeof rerankerStatusSchema>;
const encodingIdSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const modelStatusSchema = z.strictObject({
  state: z.enum(modelStates),
  encodingId: encodingIdSchema,
  device: z.enum(modelDevices),
  dimensions: z.literal(EMBEDDING_MODEL.dimensions),
  error: z.enum(embeddingErrorCodes).optional(),
  resource: resourceFailureSchema.optional(),
  threads: z.int().min(1).max(64),
  progress: modelProgressSchema.optional(),
  reranker: rerankerStatusSchema.optional(),
});
export type ModelStatus = z.infer<typeof modelStatusSchema>;
export const modelPreparationParamsSchema = z.strictObject({ preparationId: z.string().uuid() });
export const modelPreparationSchema = z.strictObject({
  preparationId: z.string().uuid(),
  status: modelStatusSchema,
});
export type ModelPreparation = z.infer<typeof modelPreparationSchema>;
export const embeddingRequestSchema = z.strictObject({
  kind: z.enum(["query", "document"]),
  inputs: z
    .array(z.string().refine((text) => text.trim().length > 0))
    .min(1)
    .max(EMBEDDING_MODEL.maxInputs),
});
export const embeddingVectorSchema = z
  .array(z.number().finite())
  .length(EMBEDDING_MODEL.dimensions)
  .refine(
    (vector) =>
      Math.abs(Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0)) - 1) < 0.001,
  );
export const embeddingResultSchema = z.strictObject({
  encodingId: encodingIdSchema,
  vectors: z.array(embeddingVectorSchema).min(1).max(EMBEDDING_MODEL.maxInputs),
});
