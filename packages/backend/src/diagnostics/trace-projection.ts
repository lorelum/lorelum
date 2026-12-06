import { defaultLogDirectory } from "@lorelum/config";
import {
  collectTraceLogs,
  type LogContext,
  type LogRecord,
  type TraceId,
  type TraceLogCollection,
} from "@lorelum/log";

export interface TraceDiagnosticFact {
  readonly event: string;
  readonly time: string;
  readonly traceId?: TraceId;
  readonly requestId?: string;
  readonly operationId?: string;
  readonly preparationId?: string;
  readonly nativeRunId?: string;
  readonly route?: string;
  readonly method?: "GET" | "POST";
  readonly status?: number;
  readonly buildIdentity?: string;
  readonly readiness?: "pending" | "ready" | "failed";
  readonly exitCode?: number;
  readonly signal?: string;
  readonly stdoutBytes?: number;
  readonly stderrBytes?: number;
  readonly durationMs?: number;
  readonly count?: number;
  readonly code?: string;
}

export interface TraceDiagnosticProjection {
  readonly traceId: TraceId;
  readonly facts: readonly TraceDiagnosticFact[];
  readonly missingEvidence: readonly string[];
}

export interface ReadTraceDiagnosticFactsOptions {
  /** Test-only managed log root override; production uses `~/.lorelum/logs`. */
  readonly logDirectory?: string;
}

function text(context: LogContext | undefined, key: string): string | undefined {
  const value = context?.[key];
  return typeof value === "string" ? value : undefined;
}

function number(context: LogContext | undefined, key: string): number | undefined {
  const value = context?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function optional<T>(value: T | undefined, key: string): Record<string, T> {
  return value === undefined ? {} : { [key]: value };
}

function factFromRecord(record: LogRecord): TraceDiagnosticFact {
  const context = record.context;
  const route = text(context, "route");
  const method = text(context, "method");
  const readiness = text(context, "readiness");
  return {
    event: record.message,
    time: record.time,
    ...optional(record.traceId, "traceId"),
    ...optional(record.requestId, "requestId"),
    ...optional(record.operationId, "operationId"),
    ...optional(record.preparationId, "preparationId"),
    ...optional(record.nativeRunId, "nativeRunId"),
    ...optional(route, "route"),
    ...(method === "GET" || method === "POST" ? { method } : {}),
    ...optional(number(context, "status"), "status"),
    ...optional(text(context, "buildIdentity"), "buildIdentity"),
    ...(readiness === "pending" || readiness === "ready" || readiness === "failed"
      ? { readiness }
      : {}),
    ...optional(number(context, "exitCode"), "exitCode"),
    ...optional(text(context, "signal"), "signal"),
    ...optional(number(context, "stdoutBytes"), "stdoutBytes"),
    ...optional(number(context, "stderrBytes"), "stderrBytes"),
    ...optional(number(context, "durationMs"), "durationMs"),
    ...optional(number(context, "count"), "count"),
    ...optional(text(context, "code"), "code"),
  };
}

/** Projects diagnostic facts from an already-collected trace log set without re-scanning disk. */
export function projectTraceDiagnosticFacts(
  traceId: TraceId,
  collection: TraceLogCollection,
): TraceDiagnosticProjection {
  const direct = collection.directRecords.filter(
    (record) =>
      record.level === "error" ||
      record.level === "warn" ||
      /^(?:native\.|backend\.|trace\.|cli\.command\.)/.test(record.message),
  );
  const shared = collection.sharedRecords.filter((record) =>
    /^(?:native\.|backend\.(?:preparation|operation)\.)/.test(record.message),
  );
  const facts = [...direct, ...shared]
    .sort((left, right) => left.time.localeCompare(right.time))
    .map(factFromRecord);
  return {
    traceId,
    facts,
    missingEvidence:
      facts.length === 0
        ? [...new Set([...collection.missing, "trace-diagnostics-not-found"])]
        : collection.missing,
  };
}

/**
 * A narrow feedback-default projection. It reads only managed same-trace
 * records and intentionally drops generic context such as query/raw output.
 */
export async function readTraceDiagnosticFacts(
  traceId: TraceId,
  options: ReadTraceDiagnosticFactsOptions = {},
): Promise<TraceDiagnosticProjection> {
  const collection = await collectTraceLogs({
    rootDirectory: options.logDirectory ?? defaultLogDirectory(),
    traceId,
    limit: 1_000,
  });
  return projectTraceDiagnosticFacts(traceId, collection);
}
