import buildConfig from "../../../../../native/embedding/build-config.json";

export const modelStates = ["unloaded", "loading", "ready", "unloading", "failed"] as const;
export const modelDevices = ["cpu", "metal", "cuda"] as const;
export type ModelDevice = (typeof modelDevices)[number];
export const modelDeviceOverrides = ["auto", ...modelDevices] as const;
export type ModelDeviceOverride = (typeof modelDeviceOverrides)[number];

export function parseModelDeviceOverride(
  value: string | undefined,
): ModelDeviceOverride | undefined {
  if (value === undefined) return undefined;
  return (modelDeviceOverrides as readonly string[]).includes(value)
    ? (value as ModelDeviceOverride)
    : undefined;
}

export const EMBEDDING_MODEL = Object.freeze({
  sha256: buildConfig.model.sha256,
  bytes: buildConfig.model.bytes,
  dimensions: 384,
  maxInputs: 64,
});
/**
 * Fixed identity for the pinned model and encoding recipe. Keep this value when changing an
 * operational setting so existing semantic indexes retain their Profile directory.
 */
export const ENCODING_ID = "ed34b3105cb6c3ab217fdb7b7c926c05808bd47474468c2f74a5110a590a42de";
export type ModelState = (typeof modelStates)[number];
export interface EmbeddingResult {
  readonly encodingId: string;
  readonly vectors: number[][];
}

/** File preparation is complete before a native process owns these resources. */
export interface PreparedEmbeddingResources {
  readonly modelPath: string;
  readonly executable: string;
  readonly buildIdentity: string;
}

/** The service owns admission/state; this handle owns one native process lifetime. */
export interface EmbeddingRuntime {
  start(signal: AbortSignal, deadline: number): Promise<ModelDevice | void>;
  encodeBatch(
    inputs: readonly string[],
    signal: AbortSignal,
    kind?: "query" | "document",
  ): Promise<number[][]>;
  stop(deadline: number): Promise<void>;
  readonly exited: Promise<void>;
}
