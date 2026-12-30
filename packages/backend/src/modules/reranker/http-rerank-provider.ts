import type { RerankRequest } from "@lorelum/engine";
import {
  readBoundedJson,
  RerankerProviderError,
  resolveEndpointUrl,
  type RerankFetch,
  type RerankScoreProvider,
} from "./types";

export interface HttpRerankProviderOptions {
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey?: string;
  readonly fetchImpl?: RerankFetch;
}

/** Standard HTTP Rerank API provider (`POST <baseUrl>/rerank`, e.g. vLLM/TEI/Cohere/Jina/SiliconFlow). */
export function createHttpRerankProvider(options: HttpRerankProviderOptions): RerankScoreProvider {
  const endpoint = resolveEndpointUrl(options.baseUrl, "/rerank");
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    kind: "rerank",
    async score(request: RerankRequest, signal: AbortSignal): Promise<readonly number[]> {
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      if (options.apiKey !== undefined) {
        headers.authorization = `Bearer ${options.apiKey}`;
      }
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: options.model,
          query: request.query,
          documents: request.candidates.map((candidate) => candidate.cardText),
          top_n: request.candidates.length,
          return_documents: false,
        }),
        redirect: "error",
        signal,
      });
      const payload = await readBoundedJson(response);
      if (typeof payload !== "object" || payload === null) {
        throw new RerankerProviderError(
          "malformed-response",
          "Rerank API payload is not an object",
        );
      }
      const results = (payload as Record<string, unknown>).results;
      if (!Array.isArray(results)) {
        throw new RerankerProviderError(
          "malformed-response",
          "Rerank API payload has no results array",
        );
      }
      const count = request.candidates.length;
      const assigned = new Map<number, number>();
      let minScore = Number.POSITIVE_INFINITY;
      for (const entry of results) {
        if (typeof entry !== "object" || entry === null) continue;
        const item = entry as Record<string, unknown>;
        const index = item.index;
        const score = typeof item.relevance_score === "number" ? item.relevance_score : item.score;
        if (
          typeof index !== "number" ||
          !Number.isInteger(index) ||
          index < 0 ||
          index >= count ||
          assigned.has(index) ||
          typeof score !== "number" ||
          !Number.isFinite(score)
        ) {
          continue;
        }
        assigned.set(index, score);
        if (score < minScore) minScore = score;
      }
      if (assigned.size === 0) {
        throw new RerankerProviderError(
          "empty-ranking",
          "Rerank API returned no valid candidate scores",
        );
      }
      return request.candidates.map(
        (candidate, index) => assigned.get(index) ?? minScore - 1 - candidate.stage1Rank,
      );
    },
  };
}
