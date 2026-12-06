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
  "truncated",
  "traceId",
  "requestId",
  "operationId",
  "preparationId",
  "nativeRunId",
  "invocationId",
]);

/** Records already constructed and sanitized by `createLogRecord`. */
const trustedRecords = new WeakSet<LogRecord>();
/** Cached JSONL line for immutable records so sinks avoid duplicate JSON.stringify. */
const serializedLines = new WeakMap<LogRecord, string>();

function fitsByteBudget(json: string, maxJsonBytes: number): boolean {
  if (json.length > maxJsonBytes) return false;
  if (json.length * 3 <= maxJsonBytes) return true;
  return Buffer.byteLength(json, "utf8") <= maxJsonBytes;
}

function finalizeRecord(record: LogRecord, json: string): LogRecord {
  Object.freeze(record);
  trustedRecords.add(record);
  serializedLines.set(record, `${json}\n`);
  return record;
}

function contextFromInput(input: LogEventInput): LogContext | undefined {
  let merged: Record<string, unknown> | undefined;
  if (input.context !== undefined) {
    merged = { ...input.context };
  }
  for (const [key, value] of Object.entries(input)) {
    if (reservedKeys.has(key)) continue;
    merged ??= {};
    merged[key] = value;
  }
  return merged === undefined ? undefined : sanitizeLogContext(merged);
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
    ...(depth < 3 && error.errors !== undefined && error.errors.length > 0
      ? { errors: error.errors.slice(0, 4).map((entry) => compactError(entry, depth + 1)) }
      : {}),
  };
}

function transportBound(record: LogRecord, maxBytes: number): LogRecord {
  // Reserve 1 byte for the JSONL trailing newline emitted by serializeLogRecord.
  const maxJsonBytes = Math.max(1, maxBytes - 1);
  const cached = serializedLines.get(record);
  if (cached !== undefined) {
    const jsonLength = cached.length - 1;
    if (
      jsonLength <= maxJsonBytes &&
      (jsonLength * 3 <= maxJsonBytes || Buffer.byteLength(cached, "utf8") - 1 <= maxJsonBytes)
    ) {
      return record;
    }
  }
  const initialJson = JSON.stringify(record);
  if (fitsByteBudget(initialJson, maxJsonBytes)) {
    return finalizeRecord(record, initialJson);
  }
  const correlation = pickCorrelation(record as unknown as LogContext);
  if (record.error !== undefined) {
    const compactWithError: LogRecord = {
      time: record.time,
      level: record.level,
      source: record.source,
      message: record.message,
      ...correlation,
      context: { notice: "Log record context exceeded the transport limit and was omitted." },
      error: compactError(record.error),
      truncated: true,
    };
    const json = JSON.stringify(compactWithError);
    if (fitsByteBudget(json, maxJsonBytes)) {
      return finalizeRecord(compactWithError, json);
    }
  }
  const compact: LogRecord = {
    time: record.time,
    level: record.level,
    source: record.source,
    message: record.message,
    ...correlation,
    context: { notice: "Log record context exceeded the transport limit and was omitted." },
    truncated: true,
  };
  const compactJson = JSON.stringify(compact);
  if (fitsByteBudget(compactJson, maxJsonBytes)) {
    return finalizeRecord(compact, compactJson);
  }
  const minimal: LogRecord = {
    time: record.time,
    level: record.level,
    source: record.source,
    message: "Log record exceeded the transport limit.",
    truncated: true,
  };
  return finalizeRecord(minimal, JSON.stringify(minimal));
}

/**
 * Internal fast path for `LocalLogger`, whose bound base context has already
 * been sanitized at logger construction time.
 */
export function createLoggerRecord(
  level: LogLevel,
  source: string,
  message: string,
  baseContext: LogContext,
  baseCorrelation: LogCorrelation,
  callContext: LogContext | undefined,
  error: unknown,
): LogRecord {
  let mergedContext: LogContext | undefined;
  let correlation = baseCorrelation;
  if (callContext !== undefined) {
    const sanitizedCall = sanitizeLogContext(callContext);
    const combined: Record<string, unknown> = { ...baseContext };
    for (const key of Object.keys(callContext)) {
      if (sanitizedCall !== undefined && Object.hasOwn(sanitizedCall, key)) {
        combined[key] = sanitizedCall[key];
      } else {
        delete combined[key];
      }
    }
    mergedContext = combined;
    correlation = pickCorrelation(combined);
  } else if (Object.keys(baseContext).length > 0) {
    mergedContext = baseContext;
  }
  const serializedError = serializeError(error);
  const record: LogRecord = {
    time: new Date().toISOString(),
    level,
    source,
    message,
    ...correlation,
    ...(mergedContext !== undefined && Object.keys(mergedContext).length > 0
      ? { context: mergedContext }
      : {}),
    ...(serializedError === undefined ? {} : { error: serializedError }),
  };
  return transportBound(record, DEFAULT_LOG_RECORD_BYTES);
}

export function createLogRecord(
  input: LogEventInput | LogRecord,
  options: {
    readonly maxBytes?: number;
  } = {},
): LogRecord {
  const maxBytes = options.maxBytes ?? DEFAULT_LOG_RECORD_BYTES;
  if (trustedRecords.has(input as LogRecord)) {
    return transportBound(input as LogRecord, maxBytes);
  }
  const eventInput = input as LogEventInput;
  if (!isLogLevel(eventInput.level)) throw new TypeError("Log level is invalid.");
  const mergedContext = contextFromInput(eventInput);
  const correlation = {
    ...(mergedContext === undefined ? {} : pickCorrelation(mergedContext)),
    ...pickCorrelation(eventInput),
  };
  const source = eventInput.source ?? eventInput.component ?? "lorelum";
  const message = eventInput.message ?? eventInput.event ?? "log";
  const error = serializeError(eventInput.error);
  const record: LogRecord = {
    time: eventInput.time ?? new Date().toISOString(),
    level: eventInput.level,
    source,
    message,
    ...correlation,
    ...(mergedContext !== undefined && Object.keys(mergedContext).length > 0
      ? { context: mergedContext }
      : {}),
    ...(error === undefined ? {} : { error }),
    ...(eventInput.truncated === true ? { truncated: true as const } : {}),
  };
  return transportBound(record, maxBytes);
}

export function serializeLogRecord(record: LogRecord): string {
  return serializedLines.get(record) ?? `${JSON.stringify(record)}\n`;
}
