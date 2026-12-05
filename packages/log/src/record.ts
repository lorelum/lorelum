import {
  isLogLevel,
  pickCorrelation,
  sanitizeLogContext,
  serializeError,
  type LogContext,
  type LogCorrelation,
  type LogLevel,
  type SerializedError,
} from "./context.js";

export const DEFAULT_LOG_RECORD_BYTES = 65_536;

export { serializeError, type SerializedError };

export interface LogRecord extends LogCorrelation {
  readonly time: string;
  readonly level: LogLevel;
  readonly source: string;
  readonly message: string;
  readonly context?: LogContext;
  readonly error?: SerializedError;
  readonly truncated?: true;
}

/**
 * Permissive input intentionally supports arbitrary caller context. The
 * optional `event` and `component` fields make migration from the early
 * diagnostics prototype mechanical, not a lasting schema requirement.
 */
export interface LogEventInput extends LogContext {
  readonly time?: string;
  readonly level: LogLevel;
  readonly source?: string;
  readonly component?: string;
  readonly message?: string;
  readonly event?: string;
  readonly context?: LogContext;
  readonly error?: unknown;
  /**
   * Internal request-scoped collection override. It is consumed by a
   * correlation-aware emitter and deliberately never persisted as context.
   */
  readonly diagnosticLevel?: "debug";
}

const reservedKeys = new Set([
  "time",
  "level",
  "source",
  "component",
  "message",
  "event",
  "context",
  "error",
  "diagnosticLevel",
  "traceId",
  "requestId",
  "operationId",
  "preparationId",
  "nativeRunId",
  "invocationId",
]);

function isSerializedError(error: unknown, depth = 0): error is SerializedError {
  if (depth > 8 || typeof error !== "object" || error === null || Array.isArray(error)) {
    return false;
  }
  if (error instanceof Error) return false;
  const candidate = error as SerializedError;
  return (
    typeof candidate.name === "string" &&
    typeof candidate.message === "string" &&
    (candidate.code === undefined ||
      typeof candidate.code === "string" ||
      typeof candidate.code === "number") &&
    (candidate.stack === undefined || typeof candidate.stack === "string") &&
    (candidate.cause === undefined || isSerializedError(candidate.cause, depth + 1)) &&
    (candidate.errors === undefined ||
      (Array.isArray(candidate.errors) &&
        candidate.errors.every((entry) => isSerializedError(entry, depth + 1))))
  );
}

function isLogRecord(input: LogEventInput | LogRecord): input is LogRecord {
  return (
    "time" in input &&
    "source" in input &&
    "message" in input &&
    !("component" in input) &&
    !("event" in input) &&
    (!("error" in input) || input.error === undefined || isSerializedError(input.error))
  );
}

function contextFromInput(input: LogEventInput): LogContext | undefined {
  const context: Record<string, unknown> = { ...(input.context ?? {}) };
  for (const [key, value] of Object.entries(input)) {
    if (!reservedKeys.has(key)) context[key] = value;
  }
  return sanitizeLogContext(context);
}

function compactError(error: SerializedError, depth = 0): SerializedError {
  const message = error.message.length > 512 ? `${error.message.slice(0, 509)}...` : error.message;
  return {
    name: error.name,
    message,
    ...(error.code === undefined ? {} : { code: error.code }),
    ...(depth < 3 && error.cause !== undefined
      ? { cause: compactError(error.cause, depth + 1) }
      : {}),
  };
}

function transportBound(record: LogRecord, maxBytes: number): LogRecord {
  // Reserve 1 byte for the JSONL trailing newline emitted by serializeLogRecord.
  const maxJsonBytes = Math.max(1, maxBytes - 1);
  if (Buffer.byteLength(JSON.stringify(record), "utf8") <= maxJsonBytes) return record;
  if (record.error !== undefined) {
    const compactWithError: LogRecord = {
      time: record.time,
      level: record.level,
      source: record.source,
      message: record.message,
      ...pickCorrelation({ ...record }),
      context: { notice: "Log record context exceeded the transport limit and was omitted." },
      error: compactError(record.error),
      truncated: true,
    };
    if (Buffer.byteLength(JSON.stringify(compactWithError), "utf8") <= maxJsonBytes) {
      return compactWithError;
    }
  }
  const compact: LogRecord = {
    time: record.time,
    level: record.level,
    source: record.source,
    message: record.message,
    ...pickCorrelation({ ...record }),
    context: { notice: "Log record context exceeded the transport limit and was omitted." },
    truncated: true,
  };
  if (Buffer.byteLength(JSON.stringify(compact), "utf8") <= maxJsonBytes) return compact;
  return {
    time: record.time,
    level: record.level,
    source: record.source,
    message: "Log record exceeded the transport limit.",
    truncated: true,
  };
}

export function createLogRecord(
  input: LogEventInput | LogRecord,
  options: {
    readonly source?: string;
    readonly context?: LogContext;
    readonly maxBytes?: number;
  } = {},
): LogRecord {
  if (isLogRecord(input)) {
    return transportBound(input as LogRecord, options.maxBytes ?? DEFAULT_LOG_RECORD_BYTES);
  }
  const eventInput = input as LogEventInput;
  if (!isLogLevel(eventInput.level)) throw new TypeError("Log level is invalid.");
  const mergedContext = {
    ...(options.context ?? {}),
    ...contextFromInput(eventInput),
  } as LogContext;
  const correlation = { ...pickCorrelation(mergedContext), ...pickCorrelation(eventInput) };
  const source = eventInput.source ?? options.source ?? eventInput.component ?? "lorelum";
  const message = eventInput.message ?? eventInput.event ?? "log";
  const error = serializeError(eventInput.error);
  const record: LogRecord = {
    time: eventInput.time ?? new Date().toISOString(),
    level: eventInput.level,
    source,
    message,
    ...correlation,
    ...(Object.keys(mergedContext).length === 0 ? {} : { context: mergedContext }),
    ...(error === undefined ? {} : { error }),
  };
  return transportBound(record, options.maxBytes ?? DEFAULT_LOG_RECORD_BYTES);
}

export function serializeLogRecord(record: LogRecord): string {
  return `${JSON.stringify(record)}\n`;
}
