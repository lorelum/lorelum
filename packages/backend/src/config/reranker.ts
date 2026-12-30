import type { ConfigFailure, ConfigRule, ConfigSource } from "@lorelum/config";
import { z } from "zod";
import { backendConfigError } from "./failure";
import type { Environment } from "./model";

export const rerankerProviders = ["responses", "rerank"] as const;
export type RerankerProvider = (typeof rerankerProviders)[number];

export const MAX_SERIALIZED_RERANKER_BYTES = 2_048;
export const RERANKER_LIMITS = Object.freeze({
  timeoutMs: Object.freeze({ minimum: 100, maximum: 60_000 }),
  candidateWidth: Object.freeze({ minimum: 2, maximum: 64 }),
});
export const DEFAULT_RERANKER_SETTINGS = Object.freeze({
  enabled: false,
  provider: "responses" as RerankerProvider,
  timeoutMs: 3_000,
  candidateWidth: 15,
});

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

const endpointUrl = z.url().refine((value) => {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) return false;
    return url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHost(url.hostname));
  } catch {
    return false;
  }
});

const apiKeyEnvName = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Z_][A-Z0-9_]*$/)
  .refine((value) => !value.startsWith("LORELUM_BACKEND_"));

const rerankerFieldsSchema = z.strictObject({
  enabled: z.boolean().default(DEFAULT_RERANKER_SETTINGS.enabled),
  provider: z.enum(rerankerProviders).default(DEFAULT_RERANKER_SETTINGS.provider),
  baseUrl: endpointUrl.optional(),
  model: z.string().trim().min(1).max(256).optional(),
  apiKeyEnv: apiKeyEnvName.optional(),
  apiKey: z.string().trim().min(1).max(512).optional(),
  timeoutMs: z
    .int()
    .min(RERANKER_LIMITS.timeoutMs.minimum)
    .max(RERANKER_LIMITS.timeoutMs.maximum)
    .default(DEFAULT_RERANKER_SETTINGS.timeoutMs),
  candidateWidth: z
    .int()
    .min(RERANKER_LIMITS.candidateWidth.minimum)
    .max(RERANKER_LIMITS.candidateWidth.maximum)
    .default(DEFAULT_RERANKER_SETTINGS.candidateWidth),
});

export const rerankerConfigSchema = rerankerFieldsSchema.superRefine((value, ctx) => {
  if (value.enabled && value.baseUrl === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["baseUrl"],
      message: "baseUrl is required when reranker is enabled",
    });
  }
  if (value.enabled && value.model === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["model"],
      message: "model is required when reranker is enabled",
    });
  }
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_SERIALIZED_RERANKER_BYTES) {
    ctx.addIssue({
      code: "custom",
      path: [],
      message: "reranker configuration exceeds maximum serialized size",
    });
  }
});

export type RerankerConfig = Readonly<z.input<typeof rerankerConfigSchema>>;
export type ResolvedRerankerConfig = Readonly<z.output<typeof rerankerConfigSchema>>;

function issueSubject(issue: z.ZodIssue): string {
  const [section] = issue.path;
  let path: string[];
  if (section === undefined) {
    path = [];
  } else if (
    typeof section === "string" &&
    Object.hasOwn(rerankerFieldsSchema.shape, section) &&
    issue.path.length === 1
  ) {
    path = [section];
  } else {
    return "reranker section";
  }

  if (issue.code === "unrecognized_keys") {
    const [unknownKey] = issue.keys;
    if (unknownKey !== undefined) path.push(unknownKey);
  }
  return path.length === 0 ? "reranker section" : `reranker.${path.join(".")}`;
}

function issueReason(issue: z.ZodIssue): Extract<ConfigFailure, { kind: "setting" }>["reason"] {
  if (issue.code === "unrecognized_keys") return "unknown-key";
  if (issue.code === "invalid_type") return "type";
  if (issue.code === "too_big" || issue.code === "too_small") return "range";
  if (issue.code === "custom" && issue.path.length === 0) return "size";
  if (issue.code === "invalid_value") return "enum";
  return "format";
}

function issueRule(issue: z.ZodIssue): ConfigRule | undefined {
  if (issue.code === "unrecognized_keys") return undefined;
  if (issue.code === "custom" && issue.path.length === 0) {
    return { kind: "max-bytes", maximum: MAX_SERIALIZED_RERANKER_BYTES };
  }
  if (issue.code === "invalid_type" && issue.path.length === 0) {
    return { kind: "shape", expected: "object" };
  }

  const [section] = issue.path;
  if (issue.path.length !== 1 || typeof section !== "string") return undefined;
  if (section === "enabled") return { kind: "shape", expected: "boolean" };
  if (section === "provider") return { kind: "enum", values: rerankerProviders };
  if (section === "baseUrl") return { kind: "https-url-without-credentials-or-fragment" };
  if (section === "model" || section === "apiKeyEnv" || section === "apiKey") {
    return { kind: "shape", expected: "string" };
  }
  if (section === "timeoutMs" || section === "candidateWidth") {
    const limits = RERANKER_LIMITS[section];
    return { kind: "integer", minimum: limits.minimum, maximum: limits.maximum };
  }
  return undefined;
}

function invalidReranker(source: ConfigSource, issues: readonly z.ZodIssue[]): never {
  const issue = issues[0];
  const rule = issue === undefined ? undefined : issueRule(issue);
  const failure: ConfigFailure = {
    kind: "setting",
    source,
    subject: issue === undefined ? "reranker section" : issueSubject(issue),
    reason: issue === undefined ? "format" : issueReason(issue),
    ...(rule === undefined ? {} : { rule }),
  };
  throw backendConfigError(failure);
}

/** Resolve once at launch; services consume this immutable snapshot without rereading files. */
export function resolveRerankerConfig(
  source: unknown,
  configSource: ConfigSource = { kind: "resolved", label: "Backend reranker settings" },
): ResolvedRerankerConfig {
  const result = rerankerConfigSchema.safeParse(source === undefined ? {} : source);
  if (!result.success) invalidReranker(configSource, result.error.issues);
  return Object.freeze(result.data);
}

/** Resolve optional bearer credential from configured env var first, falling back to inline apiKey. */
export function resolveRerankerApiKey(
  config: ResolvedRerankerConfig,
  environment: Environment = process.env,
): string | undefined {
  if (!config.enabled) return undefined;
  if (config.apiKeyEnv !== undefined) {
    const fromEnv = environment[config.apiKeyEnv]?.trim();
    if (fromEnv) return fromEnv;
  }
  const inline = config.apiKey?.trim();
  return inline ? inline : undefined;
}

/** Strip inline credentials before persisting reranker config in runtime state files. */
export function stripRerankerSecrets(config: ResolvedRerankerConfig): ResolvedRerankerConfig {
  if (config.apiKey === undefined) return config;
  const { apiKey: _omitted, ...sanitized } = config;
  return Object.freeze(sanitized);
}
