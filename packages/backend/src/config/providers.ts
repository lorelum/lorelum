import type { ConfigFailure, ConfigRule, ConfigSource } from "@lorelum/config";
import { z } from "zod";
import { backendConfigError } from "./failure";
import type { Environment } from "./model";

export const providerTypes = ["responses", "rerank"] as const;
export type ProviderType = (typeof providerTypes)[number];

export const DEFAULT_PROVIDER_NAME = "deepseek";
export const DEFAULT_DEEPSEEK_PROVIDER = Object.freeze({
  type: "responses" as ProviderType,
  baseUrl: "https://api.deepseek.com/v1",
  apiKeyEnv: "DEEPSEEK_API_KEY",
});
export const DEFAULT_PROVIDERS_CONFIG = Object.freeze({
  [DEFAULT_PROVIDER_NAME]: DEFAULT_DEEPSEEK_PROVIDER,
});

export const MAX_PROVIDERS = 32;
export const MAX_SERIALIZED_PROVIDERS_BYTES = 8_192;

const PROVIDER_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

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

export const providerEntrySchema = z.strictObject({
  type: z.enum(providerTypes).default("responses"),
  baseUrl: endpointUrl,
  apiKeyEnv: apiKeyEnvName.optional(),
  apiKey: z.string().trim().min(1).max(512).optional(),
});

export const providerNameSchema = z.string().regex(PROVIDER_NAME_RE);

export const providersConfigSchema = z
  .record(providerNameSchema, providerEntrySchema)
  .superRefine((value, ctx) => {
    if (Object.keys(value).length > MAX_PROVIDERS) {
      ctx.addIssue({
        code: "custom",
        path: [],
        message: "providers configuration exceeds maximum provider count",
      });
    }
    if (Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_SERIALIZED_PROVIDERS_BYTES) {
      ctx.addIssue({
        code: "custom",
        path: [],
        message: "providers configuration exceeds maximum serialized size",
      });
    }
  });

export type ProviderEntryConfig = Readonly<z.input<typeof providerEntrySchema>>;
export type ResolvedProviderConfig = Readonly<z.output<typeof providerEntrySchema>>;
export type ProvidersConfig = Readonly<Record<string, ProviderEntryConfig>>;
export type ResolvedProvidersConfig = Readonly<Record<string, ResolvedProviderConfig>>;

function issueSubject(issue: z.ZodIssue): string {
  const [name, field] = issue.path;
  if (name === undefined) return "providers section";
  const path = [String(name)];
  if (field !== undefined) path.push(String(field));
  if (issue.code === "unrecognized_keys") {
    const [unknownKey] = issue.keys;
    if (unknownKey !== undefined) path.push(unknownKey);
  }
  return `providers.${path.join(".")}`;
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
    return { kind: "max-bytes", maximum: MAX_SERIALIZED_PROVIDERS_BYTES };
  }
  if (issue.code === "invalid_type" && issue.path.length <= 1) {
    return { kind: "shape", expected: "object" };
  }
  if (issue.path.length === 2) {
    const field = issue.path[1];
    if (field === "type") return { kind: "enum", values: providerTypes };
    if (field === "baseUrl") return { kind: "https-url-without-credentials-or-fragment" };
    if (field === "apiKeyEnv" || field === "apiKey") {
      return { kind: "shape", expected: "string" };
    }
  }
  return undefined;
}

function invalidProviders(source: ConfigSource, issues: readonly z.ZodIssue[]): never {
  const issue = issues[0];
  const rule = issue === undefined ? undefined : issueRule(issue);
  const failure: ConfigFailure = {
    kind: "setting",
    source,
    subject: issue === undefined ? "providers section" : issueSubject(issue),
    reason: issue === undefined ? "format" : issueReason(issue),
    ...(rule === undefined ? {} : { rule }),
  };
  throw backendConfigError(failure);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Resolve once at launch; services consume this immutable snapshot without rereading files. */
export function resolveProvidersConfig(
  source: unknown,
  configSource: ConfigSource = { kind: "resolved", label: "Backend provider settings" },
): ResolvedProvidersConfig {
  let candidate: unknown = source === undefined ? {} : source;
  if (isPlainRecord(candidate)) {
    const rawDefault = candidate[DEFAULT_PROVIDER_NAME];
    candidate = {
      ...candidate,
      [DEFAULT_PROVIDER_NAME]:
        rawDefault === undefined
          ? DEFAULT_DEEPSEEK_PROVIDER
          : isPlainRecord(rawDefault)
            ? { ...DEFAULT_DEEPSEEK_PROVIDER, ...rawDefault }
            : rawDefault,
    };
  }
  const result = providersConfigSchema.safeParse(candidate);
  if (!result.success) invalidProviders(configSource, result.error.issues);
  const frozen: Record<string, ResolvedProviderConfig> = {};
  for (const [name, entry] of Object.entries(result.data)) {
    frozen[name] = Object.freeze(entry);
  }
  return Object.freeze(frozen);
}

/** Resolve optional bearer credential from configured env var first, falling back to inline apiKey. */
export function resolveProviderApiKey(
  provider: ResolvedProviderConfig,
  environment: Environment = process.env,
): string | undefined {
  if (provider.apiKeyEnv !== undefined) {
    const fromEnv = environment[provider.apiKeyEnv]?.trim();
    if (fromEnv) return fromEnv;
  }
  const inline = provider.apiKey?.trim();
  return inline ? inline : undefined;
}

/** Strip inline credentials before passing provider metadata to a child process. */
export function stripProviderSecrets(provider: ResolvedProviderConfig): ResolvedProviderConfig {
  if (provider.apiKey === undefined) return provider;
  const { apiKey: _omitted, ...sanitized } = provider;
  return Object.freeze(sanitized);
}
