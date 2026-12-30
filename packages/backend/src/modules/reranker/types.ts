import type { QueryRerankerPort, RerankRequest, RerankResultItem } from "@lorelum/engine";
import type { ProviderType } from "../../config/providers";

export const MAX_RERANK_RESPONSE_BYTES = 512 * 1024;

export type RerankFetch = (input: string, init: RequestInit) => Promise<Response>;

export interface RerankScoreProvider {
  readonly kind: ProviderType;
  score(request: RerankRequest, signal: AbortSignal): Promise<readonly number[]>;
}

export interface RerankerService {
  readonly enabled: boolean;
  readonly provider?: string;
  readonly providerType?: ProviderType;
  readonly candidateWidth: number;
  rerank(request: RerankRequest, signal?: AbortSignal): Promise<readonly RerankResultItem[]>;
  asPort(signal?: AbortSignal): QueryRerankerPort;
}

export class RerankerProviderError extends Error {
  readonly reason: string;

  constructor(reason: string, message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = "RerankerProviderError";
    this.reason = reason;
  }
}

export function resolveEndpointUrl(baseUrl: string, suffix: "/responses" | "/rerank"): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  return trimmed.endsWith(suffix) ? trimmed : `${trimmed}${suffix}`;
}

export async function readBoundedJson(
  response: Response,
  maxBytes = MAX_RERANK_RESPONSE_BYTES,
): Promise<unknown> {
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new RerankerProviderError(
      `http-${response.status}`,
      `Reranker endpoint returned HTTP ${response.status}`,
    );
  }
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      throw new RerankerProviderError(
        "response-too-large",
        `Reranker response exceeded ${maxBytes} bytes`,
      );
    }
  }
  let text: string;
  if (response.body === null) {
    text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new RerankerProviderError(
        "response-too-large",
        `Reranker response exceeded ${maxBytes} bytes`,
      );
    }
  } else {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const parts: string[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new RerankerProviderError(
            "response-too-large",
            `Reranker response exceeded ${maxBytes} bytes`,
          );
        }
        parts.push(decoder.decode(value, { stream: true }));
      }
      parts.push(decoder.decode());
    } finally {
      reader.releaseLock();
    }
    text = parts.join("");
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new RerankerProviderError("invalid-json", "Reranker endpoint returned invalid JSON", {
      cause: error,
    });
  }
}
