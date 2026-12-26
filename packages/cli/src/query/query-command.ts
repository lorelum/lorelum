import type { ConfigReader } from "@lorelum/config";
import { backendCliError } from "../backend/error";
import {
  BackendError,
  BackendRemoteError,
  backendErrorCodes,
  backendRemoteErrorCodes,
  embeddingErrorCodes,
  EmbeddingError,
} from "@lorelum/backend/protocol";
import {
  InvalidProjectRootError,
  InvalidQueryRequestError,
  KeywordIndexError,
  KeywordIndexUnavailableError,
  parseQueryRequest,
  QUERY_REQUEST_LIMITS,
  StoreBusyError,
  StoreRecoveryRequiredError,
  VECTOR_RETRIEVAL_METHOD_IDS,
  isVectorRetrievalMethodId,
  type QueryHit,
  type QueryResult,
  type QueryService,
  type ProjectContextSnapshot,
  type StorageRoot,
  type VectorRetrievalMethodId,
  queryContentAddressedKeyword,
} from "@lorelum/engine";

import type { JsonValue } from "../output/protocol.js";
import type { CommandDefinition, CommandInvocation } from "../registry.js";
import {
  CliError,
  cliErrorCodes,
  frameworkErrorCodes,
  invalidInvocationError,
} from "../runtime/errors.js";
import { resolveInvocationStorageRoot } from "../store/storage-root.js";
import {
  backendProjectTargetOptions,
  resolveProjectInvocationOptions,
  type ProjectContextResolver,
} from "../project-context/service.js";
import { queryResultSchema } from "./result-schema.js";
import type { SemanticRuntimeClient, SemanticRuntimeResult } from "./runtime-client.js";
import {
  DEFAULT_QUERY_SETTINGS,
  DEFAULT_QUERY_TEXT_SETTINGS,
  loadSemanticRetrievalSettings,
  QUERY_SETTING_RANGES,
  type QuerySettings,
  type QueryTextSettings,
  type SemanticRetrievalSettings,
} from "./settings.js";
import { renderQueryDecisionText, renderQueryVerboseText } from "./text.js";
import { createEmptyQueryExplanation } from "./empty-result.js";
import type { TraceId } from "@lorelum/log";

export interface QueryContextData {
  readonly state: "ready" | "degraded";
  readonly warnings: readonly {
    readonly code: "config.invalid" | "pack.invalid" | "practice.invalid" | "source.unsafe";
    readonly layerDepth: number;
    readonly packName?: string | undefined;
    readonly practiceId?: string | undefined;
  }[];
}

export interface QueryCommandServices {
  readonly queryService: QueryService;
  readonly createClient: (traceId?: TraceId, debug?: boolean) => Promise<SemanticRuntimeClient>;
  readonly storageRoot: StorageRoot;
  /** The registry wires this to Engine; tests can keep an isolated Store-only route. */
  readonly resolveProjectContext?: ProjectContextResolver;
  readonly loadSettings?: (readConfig?: ConfigReader) => Promise<QuerySettings>;
  readonly loadTextSettings?: (readConfig?: ConfigReader) => Promise<QueryTextSettings>;
  readonly loadSemanticSettings?: (readConfig?: ConfigReader) => Promise<SemanticRetrievalSettings>;
}

/** Vector method IDs double as one-query overrides of `query.retrievalMethod`. */
const queryModes = Object.freeze(["semantic", "keyword", ...VECTOR_RETRIEVAL_METHOD_IDS] as const);
type QueryMode = (typeof queryModes)[number];
const queryErrorCodes = Object.freeze([
  ...new Set([
    ...frameworkErrorCodes,
    cliErrorCodes.queryConfigInvalid,
    ...backendErrorCodes,
    ...embeddingErrorCodes,
    ...backendRemoteErrorCodes,
  ]),
]);

function parseMode(value: unknown): QueryMode {
  if (value === undefined) return "semantic";
  if (typeof value !== "string" || !queryModes.includes(value as QueryMode)) {
    throw invalidInvocationError(
      `--mode must be ${queryModes.slice(0, -1).join(", ")}, or ${queryModes.at(-1)}.`,
    );
  }
  return value as QueryMode;
}

function parseTopK(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^[0-9]+$/.test(value))
    throw invalidInvocationError("--top-k must be a non-negative integer.");
  return Number(value);
}

function parseIntegerOption(
  value: unknown,
  option: string,
  min: number,
  max: number,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^-?[0-9]+$/.test(value)) {
    throw integerOptionError(option, min, max);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw integerOptionError(option, min, max);
  }
  return parsed;
}

function integerOptionError(option: string, min: number, max: number): CliError {
  return invalidInvocationError(`${option} must be an integer from ${min} through ${max}.`);
}

function toQueryResult(
  result: QueryResult | SemanticRuntimeResult,
  project: ProjectContextSnapshot | undefined,
  retrievalMethod: VectorRetrievalMethodId | undefined,
): JsonValue {
  const context =
    project !== undefined
      ? { context: projectContextData(project) }
      : "context" in result && result.context !== undefined
        ? { context: result.context }
        : {};
  // The Backend serves exactly the method the CLI sent; keyword has none.
  const method = retrievalMethod === undefined ? {} : { retrievalMethod };
  if ("state" in result) {
    if (result.state === "preparing") {
      return {
        state: result.state,
        ...method,
        preparationId: result.preparationId,
        message:
          ("message" in result ? result.message : undefined) ??
          "The local model is preparing in the background. Check lore model status, then retry this query.",
        ...context,
      };
    }
    return {
      state: result.state,
      ...method,
      operationId: result.operationId,
      indexedPracticeCount: result.indexedPracticeCount,
      totalPracticeCount: result.totalPracticeCount,
      message: "The semantic index is building in the background. Retry this query shortly.",
      ...context,
    };
  }
  return {
    mode: result.mode,
    ...(result.mode === "semantic"
      ? {
          ...method,
          ranking: result.ranking,
          profileId: result.profileId,
          coverage: result.coverage,
          ...(result.indexedPracticeCount !== undefined && result.totalPracticeCount !== undefined
            ? {
                indexedPracticeCount: result.indexedPracticeCount,
                totalPracticeCount: result.totalPracticeCount,
                ...(result.operationId === undefined ? {} : { operationId: result.operationId }),
              }
            : {}),
        }
      : {}),
    results: result.results.map((hit: QueryHit) => ({
      practiceId: hit.practiceId,
      title: hit.title,
      stage: hit.stage,
      techStack: [...hit.techStack],
      appliesWhen: hit.appliesWhen,
      severity: hit.severity,
      contentDigest: hit.contentDigest,
    })),
    ...(result.results.length === 0
      ? {
          empty: createEmptyQueryExplanation({
            mode: result.mode,
            ...(result.mode === "semantic"
              ? {
                  coverage: result.coverage,
                  indexedPracticeCount: result.indexedPracticeCount,
                  totalPracticeCount: result.totalPracticeCount,
                }
              : {}),
            emptyReason: result.emptyReason,
            context: project ?? ("context" in result ? result.context : undefined),
          }),
        }
      : {}),
    ...context,
  };
}

function projectContextData(project: ProjectContextSnapshot): JsonValue {
  return {
    state: project.state,
    warnings: project.warnings.map((warning) => ({
      code: warning.code,
      layerDepth: warning.layerDepth,
      ...(warning.packName === undefined ? {} : { packName: warning.packName }),
      ...(warning.practiceId === undefined ? {} : { practiceId: warning.practiceId }),
    })),
  };
}

async function throwVisibleQueryError(error: unknown): Promise<never> {
  if (error instanceof CliError) throw error;
  if (error instanceof InvalidQueryRequestError)
    throw invalidInvocationError(
      "The query or its options are invalid. Check the query text, --top-k and --mode.",
      { cause: error },
    );
  if (error instanceof BackendError || error instanceof EmbeddingError) {
    throw await backendCliError(error);
  }
  if (error instanceof BackendRemoteError) {
    throw new CliError(error.code, queryRemoteErrorMessage(error.code), undefined, {
      cause: error,
    });
  }
  if (error instanceof KeywordIndexUnavailableError) {
    throw new CliError(cliErrorCodes.queryUnavailable, "Keyword query is unavailable.", undefined, {
      cause: error,
    });
  }
  if (error instanceof KeywordIndexError) {
    throw new CliError(cliErrorCodes.queryFailed, "Keyword query failed.", undefined, {
      cause: error,
    });
  }
  if (error instanceof StoreBusyError) {
    throw new CliError(cliErrorCodes.storeBusy, "The local Pack store is busy.", undefined, {
      cause: error,
    });
  }
  if (error instanceof StoreRecoveryRequiredError) {
    throw new CliError(
      cliErrorCodes.storeRecoveryRequired,
      "The local Pack store requires recovery.",
      undefined,
      { cause: error },
    );
  }
  if (error instanceof InvalidProjectRootError)
    throw invalidInvocationError("--project-root must point to a valid project directory.", {
      cause: error,
    });
  throw error;
}

function queryRemoteErrorMessage(code: (typeof backendRemoteErrorCodes)[number]): string {
  switch (code) {
    case "usage.invalid":
      return "The command invocation is invalid.";
    case "query.unavailable":
      return "The keyword index for the combined ranking is unavailable. Retry with --mode multi-view-vector for pure vector results.";
    case "query.failed":
      return "The keyword search for the combined ranking failed. Retry with --mode multi-view-vector for pure vector results.";
    case "semantic.index-not-ready":
      return "Build the semantic index before running a semantic query.";
    case "semantic.index-incompatible":
      return "The semantic index is incompatible; build or rebuild it.";
    case "semantic.index-failed":
      return "The semantic index could not answer the query.";
    case "semantic.embedding-failed":
      return "Semantic query embedding failed.";
    case "store.busy":
      return "The local Pack store is busy.";
    case "store.recovery-required":
      return "The local Pack store requires recovery.";
  }
}

export function createQueryCommand(services: QueryCommandServices): CommandDefinition {
  return {
    name: "query",
    summary: "Find current Practices by semantic or keyword relevance.",
    positionals: [{ name: "text", required: true }],
    options: [
      {
        longFlag: "--mode",
        description:
          "Use the configured semantic method (default), keyword for offline search, or single-vector / multi-view-vector for pure vector search. Complete semantic multi-view results combine vector and keyword rankings.",
        helpHint: "keyword is offline; explicit vector methods bypass fusion",
        value: { name: "mode", required: true },
        optionRequired: false,
        defaultValue: "semantic",
        values: queryModes,
      },
      {
        longFlag: "--top-k",
        description: "Return at most this many matching Practices.",
        helpHint: `Maximum matches: ${QUERY_REQUEST_LIMITS.minLimit}–${QUERY_REQUEST_LIMITS.maxLimit} (default: ${QUERY_REQUEST_LIMITS.defaultLimit})`,
        value: { name: "n", required: true },
        optionRequired: false,
      },
      {
        longFlag: "--max-wait-ms",
        description: "Wait at most this many milliseconds for semantic index progress.",
        helpHint: `${QUERY_SETTING_RANGES.maxWaitMs.min}–${QUERY_SETTING_RANGES.maxWaitMs.max}; uses query.maxWaitMs if omitted (built-in default: ${DEFAULT_QUERY_SETTINGS.maxWaitMs})`,
        value: { name: "milliseconds", required: true },
        optionRequired: false,
      },
      {
        longFlag: "--min-coverage-percent",
        description:
          "Require this percentage of current Practices before returning a partial result.",
        helpHint: `${QUERY_SETTING_RANGES.minCoveragePercent.min}–${QUERY_SETTING_RANGES.minCoveragePercent.max}; uses query.minCoveragePercent if omitted (built-in default: ${DEFAULT_QUERY_SETTINGS.minCoveragePercent})`,
        value: { name: "percent", required: true },
        optionRequired: false,
      },
      {
        longFlag: "--require-complete",
        description: "Return only a complete semantic result for this invocation.",
        helpHint: "Require complete coverage; cannot combine with --min-coverage-percent",
        optionRequired: false,
      },
      {
        longFlag: "--verbose",
        description: "Show every result field in text output; JSON is always complete.",
        optionRequired: false,
      },
    ],
    help: {
      argumentNotes: {
        text: `Non-empty after trim; max ${QUERY_REQUEST_LIMITS.maxCodePoints.toLocaleString("en-US")} Unicode code points.`,
      },
      examples: [
        {
          id: "root-query",
          args: ["How should I report an engineering conclusion?"],
        },
      ],
    },
    resultSchema: queryResultSchema,
    errorCodes: queryErrorCodes,
    exitCodes: [0, 1, 2],
    usesStoreRoot: true,
    async handler(invocation) {
      try {
        if (invocation.options.verbose !== undefined && invocation.options.verbose !== true)
          throw invalidInvocationError("--verbose is a flag and takes no value.");
        const text = invocation.positionals[0];
        if (text === undefined)
          throw invalidInvocationError("Provide query text. Run lore query --help for usage.");
        const mode = parseMode(invocation.options.mode);
        const limit = parseTopK(invocation.options.topK);
        const maxWaitOverride = parseIntegerOption(
          invocation.options.maxWaitMs,
          "--max-wait-ms",
          QUERY_SETTING_RANGES.maxWaitMs.min,
          QUERY_SETTING_RANGES.maxWaitMs.max,
        );
        const minCoverageOverride = parseIntegerOption(
          invocation.options.minCoveragePercent,
          "--min-coverage-percent",
          QUERY_SETTING_RANGES.minCoveragePercent.min,
          QUERY_SETTING_RANGES.minCoveragePercent.max,
        );
        if (invocation.options.requireComplete === true && minCoverageOverride !== undefined) {
          throw invalidInvocationError(
            "Use --require-complete or --min-coverage-percent, not both.",
          );
        }
        // Validate domain input before resolving or connecting to the Backend.
        const parsedRequest = parseQueryRequest(limit === undefined ? { text } : { text, limit });
        const root = resolveInvocationStorageRoot(
          invocation.options.storeRoot,
          services.storageRoot,
        );
        const projectOptions = resolveProjectInvocationOptions(invocation.options);
        const request =
          limit === undefined
            ? { text: parsedRequest.text }
            : { text: parsedRequest.text, limit: parsedRequest.limit };
        const retrievalMethod =
          mode === "keyword"
            ? undefined
            : isVectorRetrievalMethodId(mode)
              ? mode
              : (
                  await (services.loadSemanticSettings === undefined
                    ? loadSemanticRetrievalSettings({}, invocation.readConfig)
                    : services.loadSemanticSettings(invocation.readConfig))
                ).retrievalMethod;
        const settings =
          retrievalMethod === undefined
            ? DEFAULT_QUERY_SETTINGS
            : ((await services.loadSettings?.(invocation.readConfig)) ?? DEFAULT_QUERY_SETTINGS);
        const textFormat =
          retrievalMethod === undefined
            ? (
                (await services.loadTextSettings?.(invocation.readConfig)) ??
                DEFAULT_QUERY_TEXT_SETTINGS
              ).textFormat
            : settings.textFormat;
        const maxWaitMs = maxWaitOverride ?? settings.maxWaitMs;
        const minCoveragePercent =
          invocation.options.requireComplete === true
            ? 100
            : (minCoverageOverride ?? settings.minCoveragePercent);
        const project =
          mode !== "keyword" || services.resolveProjectContext === undefined
            ? undefined
            : await services.resolveProjectContext(root, projectOptions);
        // Keyword is the only mode without a vector method.
        const result =
          retrievalMethod === undefined
            ? await queryKeyword(
                services,
                root,
                project,
                projectOptions.cacheRoot,
                request,
                invocation,
              )
            : await (
                await services.createClient(invocation.traceId, invocation.options.debug === true)
              ).query(root, {
                ...request,
                mode: "semantic",
                retrievalMethod,
                ranking:
                  mode === "semantic" && retrievalMethod === "multi-view-vector"
                    ? "rrf60"
                    : "vector",
                maxWaitMs,
                minCoveragePercent,
                ...backendProjectTargetOptions(projectOptions),
              });
        const data = toQueryResult(result, project, retrievalMethod);
        return {
          data,
          ...(dataIsPending(data) ? { exitCode: 1 as const } : {}),
          textRenderer:
            invocation.options.verbose === true || textFormat === "full"
              ? renderQueryVerboseText
              : (payload) => renderQueryDecisionText(payload, textFormat),
        };
      } catch (error) {
        return throwVisibleQueryError(error);
      }
    },
  };
}

async function queryKeyword(
  services: QueryCommandServices,
  root: StorageRoot,
  project:
    | Awaited<ReturnType<NonNullable<QueryCommandServices["resolveProjectContext"]>>>
    | undefined,
  cacheRoot: string,
  request: { readonly text: string; readonly limit?: number },
  invocation: Pick<CommandInvocation, "traceId" | "diagnostics">,
): Promise<QueryResult> {
  if (project === undefined)
    return services.queryService.query(
      root,
      request,
      invocation.diagnostics === undefined
        ? undefined
        : { emitter: invocation.diagnostics, traceId: invocation.traceId },
    );
  return queryContentAddressedKeyword(project, cacheRoot, request, {
    sourceSlotId: project.projectRootId,
  });
}

function dataIsPending(data: JsonValue): boolean {
  return (
    typeof data === "object" &&
    data !== null &&
    "state" in data &&
    (data.state === "preparing" || data.state === "indexing")
  );
}
