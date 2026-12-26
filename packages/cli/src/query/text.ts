import { DEFAULT_VECTOR_RETRIEVAL_METHOD_ID } from "@lorelum/engine";

import type { JsonValue } from "../output/protocol.js";
import { renderStructuredText } from "../output/structured-text.js";
import type { EmptyQueryExplanation } from "./empty-result.js";
import type { QueryTextFormat } from "./settings.js";

interface QueryTextContext {
  readonly state: "ready" | "degraded";
  readonly warnings: readonly {
    readonly code: string;
    readonly layerDepth: number;
    readonly packName?: string;
    readonly practiceId?: string;
  }[];
}

interface QueryTextHit {
  readonly practiceId: string;
  readonly appliesWhen: string;
  readonly severity: string;
}

interface QueryTextData {
  readonly state?: "preparing" | "indexing";
  readonly mode?: "semantic" | "keyword";
  readonly retrievalMethod?: string;
  readonly coverage?: "complete" | "partial";
  readonly operationId?: string;
  readonly indexedPracticeCount?: number;
  readonly totalPracticeCount?: number;
  readonly message?: string;
  readonly results?: readonly QueryTextHit[];
  readonly context?: QueryTextContext;
  readonly empty?: EmptyQueryExplanation;
}

export function renderQueryVerboseText(data: JsonValue): string {
  const result = data as QueryTextData;
  const text = renderStructuredText(data);
  return result.empty === undefined ? text : `${result.empty.message}\n${text}`;
}

/** The command constructs complete query data before selecting this text view. */
export function renderQueryDecisionText(
  data: JsonValue,
  format: Exclude<QueryTextFormat, "full"> = "summary",
): string {
  const result = data as QueryTextData;
  const context =
    result.context?.state === "degraded" || (result.context?.warnings.length ?? 0) > 0
      ? { context: result.context }
      : {};
  // Like keyword mode, only a non-default method is worth a line in decision text.
  const method =
    result.retrievalMethod === undefined ||
    result.retrievalMethod === DEFAULT_VECTOR_RETRIEVAL_METHOD_ID
      ? {}
      : { retrievalMethod: result.retrievalMethod };

  if (result.state === "preparing") {
    return renderStructuredText({
      state: result.state,
      ...method,
      message: result.message,
      ...context,
    });
  }
  if (result.state === "indexing") {
    return renderStructuredText({
      state: result.state,
      ...method,
      operationId: result.operationId,
      indexedPracticeCount: result.indexedPracticeCount,
      totalPracticeCount: result.totalPracticeCount,
      message: result.message,
      ...context,
    });
  }
  const text = renderStructuredText({
    ...(result.mode === "keyword" ? { mode: result.mode } : {}),
    ...method,
    ...(result.coverage === "partial"
      ? {
          coverage: result.coverage,
          ...(result.indexedPracticeCount === undefined || result.totalPracticeCount === undefined
            ? {}
            : {
                indexedPracticeCount: result.indexedPracticeCount,
                totalPracticeCount: result.totalPracticeCount,
              }),
        }
      : {}),
    results: result.results?.map((hit) =>
      format === "id-only"
        ? {
            practiceId: hit.practiceId,
            ...(hit.severity === "warn" ? {} : { severity: hit.severity }),
          }
        : {
            practiceId: hit.practiceId,
            appliesWhen: hit.appliesWhen,
            ...(hit.severity === "warn" ? {} : { severity: hit.severity }),
          },
    ),
    ...context,
  });
  return result.empty === undefined ? text : `${result.empty.message}\n${text}`;
}
