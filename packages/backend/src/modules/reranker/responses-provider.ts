import type { RerankRequest } from "@lorelum/engine";
import {
  readBoundedJson,
  RerankerProviderError,
  resolveEndpointUrl,
  type RerankFetch,
  type RerankScoreProvider,
} from "./types";

const RERANK_INSTRUCTIONS = [
  "You are a precise retrieval reranker for software engineering practices.",
  "Given a query and numbered candidate practice cards, order candidates from most directly relevant to least relevant for the query's problem, runtime, and stack.",
  "Penalize cross-domain mismatches (for example browser UI guidance for a backend server problem).",
  'Return ONLY a JSON object of the form {"ranked_indices":[0,1,...]} listing candidate indices in descending relevance order.',
].join(" ");

export interface ResponsesRerankProviderOptions {
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey?: string;
  readonly fetchImpl?: RerankFetch;
}

function buildInputPrompt(request: RerankRequest): string {
  const cards = request.candidates
    .map((candidate, index) => `[${index}]\n${candidate.cardText}`)
    .join("\n\n");
  return `Query:\n${request.query}\n\nCandidates:\n${cards}`;
}

function extractResponseText(payload: unknown): string {
  if (typeof payload !== "object" || payload === null) {
    throw new RerankerProviderError("malformed-response", "Responses API payload is not an object");
  }
  const record = payload as Record<string, unknown>;
  if (typeof record.output_text === "string" && record.output_text.trim().length > 0) {
    return record.output_text;
  }
  if (!Array.isArray(record.output)) {
    throw new RerankerProviderError("malformed-response", "Responses API payload has no output");
  }
  const chunks: string[] = [];
  for (const item of record.output) {
    if (typeof item !== "object" || item === null) continue;
    const outputItem = item as Record<string, unknown>;
    if (typeof outputItem.text === "string") {
      chunks.push(outputItem.text);
      continue;
    }
    if (!Array.isArray(outputItem.content)) continue;
    for (const part of outputItem.content) {
      if (typeof part !== "object" || part === null) continue;
      const contentPart = part as Record<string, unknown>;
      if (
        (contentPart.type === "output_text" || contentPart.type === "text") &&
        typeof contentPart.text === "string"
      ) {
        chunks.push(contentPart.text);
      }
    }
  }
  const combined = chunks.join("\n").trim();
  if (combined.length === 0) {
    throw new RerankerProviderError("empty-output", "Responses API returned empty text output");
  }
  return combined;
}

function parseJsonObjectFromText(rawText: string): Record<string, unknown> {
  const trimmed = rawText.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const unwrapped = fenced?.[1]?.trim() ?? trimmed;
  const candidates = [unwrapped];
  const firstBrace = unwrapped.indexOf("{");
  const lastBrace = unwrapped.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(unwrapped.slice(firstBrace, lastBrace + 1));
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Try extracted JSON slice next.
    }
  }
  throw new RerankerProviderError(
    "invalid-ranking-json",
    "Responses API output did not contain a valid JSON object",
  );
}

function parseScoresFromRankingObject(
  parsed: Record<string, unknown>,
  request: RerankRequest,
): readonly number[] {
  const count = request.candidates.length;

  if (Array.isArray(parsed.ranked_indices)) {
    const seen = new Set<number>();
    const ordered: number[] = [];
    for (const entry of parsed.ranked_indices) {
      if (typeof entry !== "number" || !Number.isInteger(entry)) continue;
      if (entry < 0 || entry >= count || seen.has(entry)) continue;
      seen.add(entry);
      ordered.push(entry);
    }
    if (ordered.length === 0) {
      throw new RerankerProviderError(
        "empty-ranking",
        "Responses API ranked_indices contained no valid candidate indices",
      );
    }
    const scores = request.candidates.map((candidate) => -1 - candidate.stage1Rank);
    for (let rank = 0; rank < ordered.length; rank += 1) {
      scores[ordered[rank]!] = count - rank;
    }
    return scores;
  }

  if (Array.isArray(parsed.scores)) {
    const assigned = new Map<number, number>();
    let minScore = Number.POSITIVE_INFINITY;
    for (const entry of parsed.scores) {
      if (typeof entry !== "object" || entry === null) continue;
      const item = entry as Record<string, unknown>;
      const index = item.index;
      const score = item.score;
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
        "Responses API scores contained no valid candidate scores",
      );
    }
    return request.candidates.map(
      (candidate, index) => assigned.get(index) ?? minScore - 1 - candidate.stage1Rank,
    );
  }

  throw new RerankerProviderError(
    "missing-ranking-field",
    "Responses API JSON object must contain ranked_indices or scores",
  );
}

/** OpenAI-compatible Responses API reranker (`POST <baseUrl>/responses`). */
export function createResponsesRerankProvider(
  options: ResponsesRerankProviderOptions,
): RerankScoreProvider {
  const endpoint = resolveEndpointUrl(options.baseUrl, "/responses");
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    kind: "responses",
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
          instructions: RERANK_INSTRUCTIONS,
          input: buildInputPrompt(request),
          store: false,
        }),
        redirect: "error",
        signal,
      });
      const payload = await readBoundedJson(response);
      const outputText = extractResponseText(payload);
      const parsed = parseJsonObjectFromText(outputText);
      return parseScoresFromRankingObject(parsed, request);
    },
  };
}
