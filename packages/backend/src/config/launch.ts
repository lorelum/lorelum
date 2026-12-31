import { isAbsolute } from "node:path";
import { z } from "zod";
import { parseModelDeviceOverride } from "../modules/embedding/model";
import { BackendError } from "../protocol/errors";
import type { Environment } from "./model";
import { providerEntrySchema, providerNameSchema } from "./providers";
import { RERANKER_LIMITS, type ResolvedRerankerRuntimeConfig } from "./reranker";

const launchKeys = [
  "LORELUM_BACKEND_DIRECTORY",
  "LORELUM_BACKEND_INSTANCE",
  "LORELUM_BACKEND_PORT",
  "LORELUM_BACKEND_LOG_DIRECTORY",
] as const;
const RERANKER_CONFIG_LAUNCH_ENV = "LORELUM_BACKEND_RERANKER_CONFIG";
const RERANKER_API_KEY_LAUNCH_ENV = "LORELUM_BACKEND_RERANKER_API_KEY";

const rerankerRuntimeLaunchSchema = z.strictObject({
  enabled: z.literal(true),
  providerName: providerNameSchema,
  providerType: providerEntrySchema.shape.type,
  baseUrl: providerEntrySchema.shape.baseUrl,
  model: z.string().trim().min(1).max(256),
  timeoutMs: z.int().min(RERANKER_LIMITS.timeoutMs.minimum).max(RERANKER_LIMITS.timeoutMs.maximum),
  candidateWidth: z
    .int()
    .min(RERANKER_LIMITS.candidateWidth.minimum)
    .max(RERANKER_LIMITS.candidateWidth.maximum),
});
const launchSchema = z.strictObject({
  runtimeDirectory: z.string().min(1).refine(isAbsolute),
  instanceId: z.string().regex(/^[a-f0-9-]{36}$/),
  port: z.number().int().min(1).max(65_535),
  logDirectory: z.string().min(1).refine(isAbsolute).optional(),
});
export type DaemonLaunch = z.infer<typeof launchSchema>;

/** Recognizes the private launch channel, not user settings. Actual values are validated below. */
export function hasDaemonLaunchEnvironment(environment: Environment = process.env): boolean {
  return launchKeys.slice(0, 3).every((key) => !!environment[key]);
}

export function consumeDaemonLaunch(environment: NodeJS.ProcessEnv = process.env): DaemonLaunch {
  const port = environment.LORELUM_BACKEND_PORT;
  const result = launchSchema.safeParse({
    runtimeDirectory: environment.LORELUM_BACKEND_DIRECTORY,
    instanceId: environment.LORELUM_BACKEND_INSTANCE,
    port: port !== undefined && /^[0-9]+$/.test(port) ? Number(port) : undefined,
    logDirectory: environment.LORELUM_BACKEND_LOG_DIRECTORY,
  });
  if (!result.success) throw new BackendError("backend.unauthorized");
  for (const key of launchKeys) delete environment[key];
  return Object.freeze(result.data);
}

/** Select only platform values required by child processes; never retain unrelated credentials. */
export function platformEnvironment(environment: Environment = process.env): NodeJS.ProcessEnv {
  const selected: NodeJS.ProcessEnv = {};
  for (const key of [
    "HOME",
    "PATH",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TZ",
    "SystemRoot",
    "WINDIR",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "LOCALAPPDATA",
  ]) {
    if (environment[key] !== undefined) selected[key] = environment[key];
  }
  const embedDevice = parseModelDeviceOverride(environment.LORE_EMBED_DEVICE);
  if (embedDevice !== undefined) {
    selected.LORE_EMBED_DEVICE = embedDevice;
  }
  const embedCpuLevel = environment.LORE_EMBED_CPU_LEVEL;
  if (
    embedCpuLevel === "scalar" ||
    embedCpuLevel === "sse42" ||
    embedCpuLevel === "avx2" ||
    embedCpuLevel === "avx2_vnni" ||
    embedCpuLevel === "avx512" ||
    embedCpuLevel === "avx512_vnni"
  ) {
    selected.LORE_EMBED_CPU_LEVEL = embedCpuLevel;
  }
  return selected;
}

export interface DaemonRerankerLaunch {
  readonly runtime?: ResolvedRerankerRuntimeConfig;
  readonly apiKey?: string;
}

export function consumeDaemonRerankerLaunch(
  environment: NodeJS.ProcessEnv = process.env,
): DaemonRerankerLaunch {
  const rawConfig = environment[RERANKER_CONFIG_LAUNCH_ENV];
  const rawApiKey = environment[RERANKER_API_KEY_LAUNCH_ENV]?.trim();
  delete environment[RERANKER_CONFIG_LAUNCH_ENV];
  delete environment[RERANKER_API_KEY_LAUNCH_ENV];
  if (rawConfig === undefined) return Object.freeze({});
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawConfig) as unknown;
  } catch (error) {
    throw new BackendError("backend.unauthorized", { cause: error });
  }
  const result = rerankerRuntimeLaunchSchema.safeParse(parsed);
  if (!result.success) {
    throw new BackendError("backend.unauthorized");
  }
  return Object.freeze({
    runtime: Object.freeze(result.data),
    ...(rawApiKey ? { apiKey: rawApiKey } : {}),
  });
}

export function daemonEnvironment(
  launch: DaemonLaunch,
  environment: Environment = process.env,
  options?: {
    readonly reranker?: ResolvedRerankerRuntimeConfig;
    readonly rerankerApiKey?: string;
  },
): NodeJS.ProcessEnv {
  const runtime = options?.reranker;
  return {
    ...platformEnvironment(environment),
    LORELUM_BACKEND_DIRECTORY: launch.runtimeDirectory,
    LORELUM_BACKEND_INSTANCE: launch.instanceId,
    LORELUM_BACKEND_PORT: String(launch.port),
    ...(launch.logDirectory === undefined
      ? {}
      : { LORELUM_BACKEND_LOG_DIRECTORY: launch.logDirectory }),
    ...(runtime === undefined ? {} : { [RERANKER_CONFIG_LAUNCH_ENV]: JSON.stringify(runtime) }),
    ...(runtime === undefined || options?.rerankerApiKey === undefined
      ? {}
      : { [RERANKER_API_KEY_LAUNCH_ENV]: options.rerankerApiKey }),
  };
}
