import type { ConfigFailure, ConfigRule, ConfigSource } from "@lorelum/config";
import { z } from "zod";
import { backendConfigError } from "./failure";
import type { Environment } from "./model";
import {
  DEFAULT_PROVIDER_NAME,
  providerNameSchema,
  resolveProviderApiKey,
  stripProviderSecrets,
  type ProviderType,
  type ResolvedProvidersConfig,
} from "./providers";

export const DEFAULT_RERANKER_MODEL = "deepseek-flash";
export const MAX_SERIALIZED_RERANKER_BYTES = 1_024;
export const RERANKER_LIMITS = Object.freeze({
  timeoutMs: Object.freeze({ minimum: 100, maximum: 60_000 }),
  candidateWidth: Object.freeze({ minimum: 2, maximum: 64 }),
});
export const DEFAULT_RERANKER_SETTINGS = Object.freeze({
  enabled: false,
  provider: DEFAULT_PROVIDER_NAME,
  model: DEFAULT_RERANKER_MODEL,
  timeoutMs: 3_000,
  candidateWidth: 15,
});

const rerankerFieldsSchema = z.strictObject({
  enabled: z.boolean().default(DEFAULT_RERANKER_SETTINGS.enabled),
  provider: providerNameSchema.default(DEFAULT_RERANKER_SETTINGS.provider),
  model: z.string().trim().min(1).max(256).default(DEFAULT_RERANKER_SETTINGS.model),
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

/** Self-contained, secret-free runtime configuration passed to the daemon when reranker is enabled. */
export interface ResolvedRerankerRuntimeConfig {
  readonly enabled: true;
  readonly providerName: string;
  readonly providerType: ProviderType;
  readonly baseUrl: string;
  readonly model: string;
  readonly timeoutMs: number;
  readonly candidateWidth: number;
}

export interface ResolvedRerankerBinding {
  readonly runtime?: ResolvedRerankerRuntimeConfig;
  readonly apiKey?: string;
}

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
  if (section === "provider" || section === "model") return { kind: "shape", expected: "string" };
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

/** Validate that an enabled reranker references a defined provider and bind its secret-free endpoint. */
export function resolveRerankerBinding(
  reranker: ResolvedRerankerConfig,
  providers: ResolvedProvidersConfig,
  options: {
    readonly environment?: Environment;
    readonly source?: ConfigSource;
  } = {},
): ResolvedRerankerBinding {
  if (!reranker.enabled) return Object.freeze({});
  const providerName = reranker.provider;
  const model = reranker.model;
  const source = options.source ?? { kind: "resolved", label: "Backend reranker settings" };
  if (providerName === undefined || !Object.hasOwn(providers, providerName)) {
    const available = Object.keys(providers);
    throw backendConfigError({
      kind: "setting",
      source,
      subject: "reranker.provider",
      reason: available.length > 0 ? "enum" : "format",
      ...(available.length > 0 ? { rule: { kind: "enum", values: available } } : {}),
    });
  }
  if (model === undefined) {
    throw backendConfigError({
      kind: "setting",
      source,
      subject: "reranker.model",
      reason: "format",
      rule: { kind: "shape", expected: "string" },
    });
  }
  const provider = providers[providerName]!;
  const sanitized = stripProviderSecrets(provider);
  const apiKey = resolveProviderApiKey(provider, options.environment);
  return Object.freeze({
    runtime: Object.freeze({
      enabled: true,
      providerName,
      providerType: sanitized.type,
      baseUrl: sanitized.baseUrl,
      model,
      timeoutMs: reranker.timeoutMs,
      candidateWidth: reranker.candidateWidth,
    }),
    ...(apiKey === undefined ? {} : { apiKey }),
  });
}
