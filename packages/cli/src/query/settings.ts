import {
  ConfigError,
  loadConfig,
  resolveLorelumPaths,
  configValueType,
  type ConfigDocument,
  type ConfigFailure,
  type ConfigRule,
  type ConfigSource,
  type ConfigReader,
  type LoadConfigOptions,
} from "@lorelum/config";
import {
  DEFAULT_VECTOR_RETRIEVAL_METHOD_ID,
  VECTOR_RETRIEVAL_METHOD_IDS,
  isVectorRetrievalMethodId,
  type VectorRetrievalMethodId,
} from "@lorelum/engine";

import { CliError } from "../runtime/errors";

export const QUERY_TEXT_FORMATS = Object.freeze(["summary", "id-only", "full"] as const);
export type QueryTextFormat = (typeof QUERY_TEXT_FORMATS)[number];

export interface QueryTextSettings {
  readonly textFormat: QueryTextFormat;
}

export interface QuerySettings extends QueryTextSettings {
  readonly maxWaitMs: number;
  readonly minCoveragePercent: number;
}

export const DEFAULT_QUERY_TEXT_SETTINGS: QueryTextSettings = Object.freeze({
  textFormat: "summary",
});

export const DEFAULT_QUERY_SETTINGS: QuerySettings = Object.freeze({
  maxWaitMs: 3_000,
  minCoveragePercent: 0,
  textFormat: DEFAULT_QUERY_TEXT_SETTINGS.textFormat,
});

export interface SemanticRetrievalSettings {
  readonly retrievalMethod: VectorRetrievalMethodId;
}

export const DEFAULT_SEMANTIC_RETRIEVAL_SETTINGS: SemanticRetrievalSettings = Object.freeze({
  retrievalMethod: DEFAULT_VECTOR_RETRIEVAL_METHOD_ID,
});

const maxWaitRule = { kind: "integer", minimum: 0, maximum: 120_000 } as const;
const coverageRule = { kind: "integer", minimum: 0, maximum: 100 } as const;

export const QUERY_SETTING_RANGES = Object.freeze({
  maxWaitMs: Object.freeze({ min: maxWaitRule.minimum, max: maxWaitRule.maximum }),
  minCoveragePercent: Object.freeze({ min: coverageRule.minimum, max: coverageRule.maximum }),
} as const);

function fileSource(options: LoadConfigOptions): ConfigSource {
  return {
    kind: "file",
    path: options.filePath ?? resolveLorelumPaths(options.homeDirectory).configFile,
  };
}

function invalid(failure: ConfigFailure | ConfigError): never {
  const error = failure instanceof ConfigError ? failure : new ConfigError(failure);
  throw new CliError("query.config-invalid", error.message, undefined, { cause: error });
}

function invalidSection(value: unknown, source: ConfigSource): never {
  const receivedType = configValueType(value);
  return invalid({
    kind: "setting",
    source,
    subject: "query section",
    reason: "type",
    rule: { kind: "shape", expected: "object" },
    ...(receivedType === undefined ? {} : { receivedType }),
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function integer(
  value: unknown,
  key: string,
  rule: Extract<ConfigRule, { kind: "integer" }>,
  source: ConfigSource,
): number | undefined {
  if (value === undefined) return undefined;
  const receivedType = configValueType(value);
  if (typeof value !== "number" || !Number.isSafeInteger(value))
    invalid({
      kind: "setting",
      source,
      subject: key,
      reason: "type",
      rule,
      ...(receivedType === undefined ? {} : { receivedType }),
    });
  if (value < rule.minimum || value > rule.maximum)
    invalid({
      kind: "setting",
      source,
      subject: key,
      reason: "range",
      rule,
      receivedScalar: value,
    });
  return value;
}

function isQueryTextFormat(value: unknown): value is QueryTextFormat {
  return typeof value === "string" && QUERY_TEXT_FORMATS.includes(value as QueryTextFormat);
}

function textFormat(value: unknown, source: ConfigSource): QueryTextFormat | undefined {
  if (value === undefined) return undefined;
  if (!isQueryTextFormat(value)) {
    const receivedType = configValueType(value);
    invalid({
      kind: "setting",
      source,
      subject: "query.textFormat",
      reason: "enum",
      rule: { kind: "enum", values: QUERY_TEXT_FORMATS },
      ...(receivedType === undefined ? {} : { receivedType }),
    });
  }
  return value;
}

async function readQuerySection(
  options: LoadConfigOptions,
  readConfig?: ConfigReader,
): Promise<
  { readonly section: Record<string, unknown>; readonly source: ConfigSource } | undefined
> {
  let document: ConfigDocument;
  try {
    document = await (readConfig === undefined ? loadConfig(options) : readConfig());
  } catch (error) {
    if (error instanceof ConfigError) invalid(error);
    throw error;
  }
  if (document.query === undefined) return undefined;
  const source = fileSource(options);
  if (!isPlainObject(document.query)) invalidSection(document.query, source);
  return { section: document.query, source };
}

/** Consumer-owned validation for text rendering: keyword ignores semantic-only wait/coverage/method fields. */
export async function loadQueryTextSettings(
  options: LoadConfigOptions = {},
  readConfig?: ConfigReader,
): Promise<QueryTextSettings> {
  const query = await readQuerySection(options, readConfig);
  if (query === undefined) return DEFAULT_QUERY_TEXT_SETTINGS;
  return Object.freeze({
    textFormat:
      textFormat(query.section.textFormat, query.source) ?? DEFAULT_QUERY_TEXT_SETTINGS.textFormat,
  });
}

/** Consumer-owned validation: unrelated query fields remain available to their owners. */
export async function loadQuerySettings(
  options: LoadConfigOptions = {},
  readConfig?: ConfigReader,
): Promise<QuerySettings> {
  const query = await readQuerySection(options, readConfig);
  if (query === undefined) return DEFAULT_QUERY_SETTINGS;
  return Object.freeze({
    maxWaitMs:
      integer(query.section.maxWaitMs, "query.maxWaitMs", maxWaitRule, query.source) ??
      DEFAULT_QUERY_SETTINGS.maxWaitMs,
    minCoveragePercent:
      integer(
        query.section.minCoveragePercent,
        "query.minCoveragePercent",
        coverageRule,
        query.source,
      ) ?? DEFAULT_QUERY_SETTINGS.minCoveragePercent,
    textFormat:
      textFormat(query.section.textFormat, query.source) ?? DEFAULT_QUERY_SETTINGS.textFormat,
  });
}

/** Only the semantic consumer validates the method; keyword remains independent. */
export async function loadSemanticRetrievalSettings(
  options: LoadConfigOptions = {},
  readConfig?: ConfigReader,
): Promise<SemanticRetrievalSettings> {
  const query = await readQuerySection(options, readConfig);
  if (query === undefined) return DEFAULT_SEMANTIC_RETRIEVAL_SETTINGS;
  const retrievalMethod = query.section.retrievalMethod;
  if (retrievalMethod === undefined) return DEFAULT_SEMANTIC_RETRIEVAL_SETTINGS;
  if (!isVectorRetrievalMethodId(retrievalMethod)) {
    const receivedType = configValueType(retrievalMethod);
    invalid({
      kind: "setting",
      source: query.source,
      subject: "query.retrievalMethod",
      reason: "enum",
      rule: { kind: "enum", values: VECTOR_RETRIEVAL_METHOD_IDS },
      ...(receivedType === undefined ? {} : { receivedType }),
    });
  }
  return Object.freeze({ retrievalMethod });
}
