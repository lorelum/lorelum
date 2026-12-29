import { resolveLorelumPaths } from "@lorelum/config";
import type { ConfigFailure, ConfigRule, ConfigSource } from "@lorelum/config";
import { isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import { z } from "zod";
import { backendConfigError } from "./failure";

export const DEFAULT_RERANKER_DOWNLOAD_URL =
  "https://huggingface.co/gpustack/bge-reranker-v2-m3-GGUF/resolve/3093af03b1a635e67b084b1d8c03c5f5e020fd05/bge-reranker-v2-m3-Q4_0.gguf";

export const MAX_SERIALIZED_RERANKER_BYTES = 2_048;
export const DEFAULT_RERANKER_SETTINGS = Object.freeze({
  enabled: true,
  threads: 4,
  timeoutMs: 8_000,
});
export const DEFAULT_RERANKER_CONFIG = Object.freeze({
  enabled: DEFAULT_RERANKER_SETTINGS.enabled,
  threads: DEFAULT_RERANKER_SETTINGS.threads,
  timeoutMs: DEFAULT_RERANKER_SETTINGS.timeoutMs,
  download: Object.freeze({
    enabled: true,
    url: DEFAULT_RERANKER_DOWNLOAD_URL,
    connectTimeoutSeconds: 30,
    stallTimeoutSeconds: 60,
    maxAttempts: 3,
  }),
});
export const RERANKER_LIMITS = Object.freeze({
  threads: Object.freeze({ minimum: 1, maximum: 64 }),
  timeoutMs: Object.freeze({ minimum: 100, maximum: 60_000 }),
  connectTimeoutSeconds: Object.freeze({ minimum: 1, maximum: 300 }),
  stallTimeoutSeconds: Object.freeze({ minimum: 1, maximum: 3_600 }),
  maxAttempts: Object.freeze({ minimum: 1, maximum: 10 }),
});

const absolutePath = z.string().min(1).refine(isAbsolute);
const sourceUrl = z.url().refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
});

const downloadSchema = z.strictObject({
  enabled: z.boolean().default(true),
  url: sourceUrl.default(DEFAULT_RERANKER_DOWNLOAD_URL),
  connectTimeoutSeconds: z
    .int()
    .min(RERANKER_LIMITS.connectTimeoutSeconds.minimum)
    .max(RERANKER_LIMITS.connectTimeoutSeconds.maximum)
    .default(30),
  stallTimeoutSeconds: z
    .int()
    .min(RERANKER_LIMITS.stallTimeoutSeconds.minimum)
    .max(RERANKER_LIMITS.stallTimeoutSeconds.maximum)
    .default(60),
  maxAttempts: z
    .int()
    .min(RERANKER_LIMITS.maxAttempts.minimum)
    .max(RERANKER_LIMITS.maxAttempts.maximum)
    .default(3),
});

const rerankerFieldsSchema = z.strictObject({
  enabled: z.boolean().default(DEFAULT_RERANKER_SETTINGS.enabled),
  modelPath: absolutePath.optional(),
  cacheDirectory: absolutePath.optional(),
  threads: z
    .int()
    .min(RERANKER_LIMITS.threads.minimum)
    .max(RERANKER_LIMITS.threads.maximum)
    .default(DEFAULT_RERANKER_SETTINGS.threads),
  timeoutMs: z
    .int()
    .min(RERANKER_LIMITS.timeoutMs.minimum)
    .max(RERANKER_LIMITS.timeoutMs.maximum)
    .default(DEFAULT_RERANKER_SETTINGS.timeoutMs),
  download: downloadSchema.prefault({}),
});

export const rerankerConfigSchema = rerankerFieldsSchema.refine(
  (value) => Buffer.byteLength(JSON.stringify(value), "utf8") <= MAX_SERIALIZED_RERANKER_BYTES,
);
export type RerankerConfig = Readonly<z.input<typeof rerankerConfigSchema>>;
export type ResolvedRerankerConfig = Readonly<
  z.output<typeof rerankerConfigSchema> & { cacheDirectory: string }
>;

function issueSubject(issue: z.ZodIssue): string {
  const [section, field] = issue.path;
  let path: string[];
  if (section === undefined) {
    path = [];
  } else if (
    typeof section === "string" &&
    Object.hasOwn(rerankerFieldsSchema.shape, section) &&
    (issue.path.length === 1 ||
      (section === "download" &&
        issue.path.length === 2 &&
        typeof field === "string" &&
        Object.hasOwn(downloadSchema.shape, field)))
  ) {
    path = issue.path.map((segment) => segment as string);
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

  const [section, field] = issue.path;
  if (issue.code === "invalid_type" && issue.path.length === 0) {
    return { kind: "shape", expected: "object" };
  }
  if (issue.code === "invalid_type" && section === "download" && issue.path.length === 1) {
    return { kind: "shape", expected: "object" };
  }
  if (issue.path.length === 1 && section === "enabled") {
    return { kind: "shape", expected: "boolean" };
  }
  if (issue.path.length === 1 && (section === "modelPath" || section === "cacheDirectory")) {
    return { kind: "non-empty-absolute-path" };
  }
  if (issue.path.length === 1 && (section === "threads" || section === "timeoutMs")) {
    const limits = RERANKER_LIMITS[section];
    return { kind: "integer", minimum: limits.minimum, maximum: limits.maximum };
  }
  if (section === "download" && typeof field === "string" && issue.path.length === 2) {
    if (field === "enabled") return { kind: "shape", expected: "boolean" };
    if (field === "url") return { kind: "https-url-without-credentials-or-fragment" };
    if (
      field === "connectTimeoutSeconds" ||
      field === "stallTimeoutSeconds" ||
      field === "maxAttempts"
    ) {
      const limits = RERANKER_LIMITS[field];
      return { kind: "integer", minimum: limits.minimum, maximum: limits.maximum };
    }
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

/** Resolve once at launch; services consume this immutable snapshot, never environment/files. */
export function resolveRerankerConfig(
  source: unknown,
  homeDirectory = homedir(),
  configSource: ConfigSource = { kind: "resolved", label: "Backend reranker settings" },
): ResolvedRerankerConfig {
  const result = rerankerConfigSchema.safeParse(source === undefined ? {} : source);
  if (!result.success) invalidReranker(configSource, result.error.issues);
  const appliedDefaultCache = result.data.cacheDirectory === undefined;
  const value = {
    ...result.data,
    cacheDirectory:
      result.data.cacheDirectory ??
      join(resolveLorelumPaths(homeDirectory).rootDirectory, "models"),
  };
  if (
    appliedDefaultCache &&
    Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_SERIALIZED_RERANKER_BYTES
  ) {
    throw backendConfigError({
      kind: "setting",
      source: {
        kind: "resolved",
        label: "resolved reranker settings after applying the cache path default",
      },
      subject: "reranker section",
      reason: "size",
      rule: { kind: "max-bytes", maximum: MAX_SERIALIZED_RERANKER_BYTES },
    });
  }
  return Object.freeze({ ...value, download: Object.freeze(value.download) });
}
