import { z } from "zod";
import type { EmbeddingConfig } from "./embedding";
import type { ProvidersConfig } from "./providers";
import type { RerankerConfig } from "./reranker";

export const BACKEND_TIMEOUT_LIMITS = Object.freeze({ minimum: 1, maximum: 120_000 });
const timeout = z
  .number()
  .int()
  .min(BACKEND_TIMEOUT_LIMITS.minimum)
  .max(BACKEND_TIMEOUT_LIMITS.maximum);
export const backendSettingsSchema = z.strictObject({
  startupTimeoutMs: timeout,
  requestTimeoutMs: timeout,
  shutdownTimeoutMs: timeout,
});
export type BackendSettings = Readonly<z.infer<typeof backendSettingsSchema>>;
export const DEFAULT_BACKEND_SETTINGS: BackendSettings = Object.freeze({
  startupTimeoutMs: 10_000,
  requestTimeoutMs: 5_000,
  shutdownTimeoutMs: 5_000,
});
export interface BackendConfig {
  readonly runtimeDirectory: string;
  readonly settings: BackendSettings;
  readonly embedding?: EmbeddingConfig;
  readonly providers?: ProvidersConfig;
  readonly reranker?: RerankerConfig;
}
export type Environment = Readonly<Record<string, string | undefined>>;
