import {
  blendRerankWithStage1,
  type QueryRerankerPort,
  type RerankRequest,
  type RerankResultItem,
} from "@lorelum/engine";
import { noopEmitter, type LogEmitter } from "@lorelum/log";
import {
  DEFAULT_RERANKER_SETTINGS,
  type ResolvedRerankerRuntimeConfig,
} from "../../config/reranker";
import { createHttpRerankProvider } from "./http-rerank-provider";
import { createResponsesRerankProvider } from "./responses-provider";
import {
  RerankerProviderError,
  type RerankFetch,
  type RerankerService,
  type RerankScoreProvider,
} from "./types";

export interface RerankerServiceOptions {
  readonly runtime?: ResolvedRerankerRuntimeConfig;
  readonly apiKey?: string;
  readonly provider?: RerankScoreProvider;
  readonly fetchImpl?: RerankFetch;
  readonly diagnostics?: LogEmitter;
}

function buildProvider(options: RerankerServiceOptions): RerankScoreProvider | undefined {
  if (options.runtime === undefined) return undefined;
  if (options.provider !== undefined) return options.provider;
  const providerOptions = {
    baseUrl: options.runtime.baseUrl,
    model: options.runtime.model,
    ...(options.apiKey === undefined ? {} : { apiKey: options.apiKey }),
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  };
  return options.runtime.providerType === "rerank"
    ? createHttpRerankProvider(providerOptions)
    : createResponsesRerankProvider(providerOptions);
}

function combineSignals(timeoutMs: number, callerSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (callerSignal === undefined) return timeoutSignal;
  return AbortSignal.any([callerSignal, timeoutSignal]);
}

function classifyFailureReason(error: unknown, timeoutSignalAborted: boolean): string {
  if (error instanceof RerankerProviderError) return error.reason;
  if (timeoutSignalAborted) return "timeout";
  if (error instanceof DOMException && error.name === "TimeoutError") return "timeout";
  if (error instanceof Error && error.name === "AbortError") return "timeout";
  return "network-error";
}

/**
 * Opt-in Stage-2 reranker adapter over pluggable external providers.
 * All remote errors and timeouts degrade losslessly to Stage-1 ordering (`[]`).
 */
export function createRerankerService(options: RerankerServiceOptions): RerankerService {
  const diagnostics = options.diagnostics ?? noopEmitter;
  const provider = buildProvider(options);
  const enabled = provider !== undefined;
  const candidateWidth =
    options.runtime?.candidateWidth ?? DEFAULT_RERANKER_SETTINGS.candidateWidth;
  const timeoutMs = options.runtime?.timeoutMs ?? DEFAULT_RERANKER_SETTINGS.timeoutMs;

  async function rerank(
    request: RerankRequest,
    callerSignal?: AbortSignal,
  ): Promise<readonly RerankResultItem[]> {
    if (provider === undefined || request.candidates.length <= 1 || callerSignal?.aborted) {
      return [];
    }
    const startedAt = Date.now();
    const signal = combineSignals(timeoutMs, callerSignal);
    try {
      const rawScores = await provider.score(request, signal);
      return blendRerankWithStage1(request.candidates, rawScores);
    } catch (error) {
      if (callerSignal?.aborted) return [];
      const reason = classifyFailureReason(error, signal.aborted);
      diagnostics.emit({
        time: new Date().toISOString(),
        level: "warn",
        component: "backend",
        event: "backend.reranker.degraded",
        context: {
          ...(options.runtime === undefined ? {} : { provider: options.runtime.providerName }),
          providerType: provider.kind,
          reason,
          candidateCount: request.candidates.length,
          durationMs: Date.now() - startedAt,
        },
      });
      return [];
    }
  }

  function asPort(signal?: AbortSignal): QueryRerankerPort {
    return {
      rerank: (request) => rerank(request, signal),
    };
  }

  return {
    enabled,
    ...(options.runtime === undefined
      ? {}
      : {
          provider: options.runtime.providerName,
          providerType: options.runtime.providerType,
        }),
    candidateWidth,
    rerank,
    asPort,
  };
}
