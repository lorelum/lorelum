export const logLevels = ["error", "warn", "info", "debug"] as const;

export type LogLevel = (typeof logLevels)[number];
export type TraceId = string & { readonly __traceId: unique symbol };

export interface LogCorrelation {
  readonly traceId?: TraceId;
  readonly requestId?: string;
  readonly operationId?: string;
  readonly preparationId?: string;
  readonly nativeRunId?: string;
  readonly invocationId?: string;
}

export const CORRELATION_RELATION_FIELDS = [
  "requestId",
  "operationId",
  "preparationId",
  "nativeRunId",
] as const;

export type LogContext = Readonly<Record<string, unknown>>;

export interface SerializedError {
  readonly name: string;
  readonly message: string;
  readonly code?: string | number;
  readonly stack?: string;
  readonly cause?: SerializedError;
  readonly errors?: readonly SerializedError[];
}

const traceIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const credentialKeyPattern =
  /^\s*(?:authorization|cookie|set[-_.]cookie|bearer[-_.]?token|token|access[-_.]?token|refresh[-_.]?token|api[-_.]?key|secret|password|private[-_.]?key|probe[-_.]?credential)\s*$/i;
const bearerValueTestPattern = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/i;
const bearerValueReplacePattern = /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const MAX_ERROR_DEPTH = 5;
const MAX_AGGREGATE_ERRORS = 8;

const priorities: Readonly<Record<LogLevel, number>> = Object.freeze({
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
});

export function redactBearerText(value: string): string {
  return value.replace(bearerValueReplacePattern, "Bearer [redacted]");
}

function isErrorLikeObject(value: unknown): value is {
  readonly name: string;
  readonly message: string;
  readonly code?: unknown;
  readonly stack?: unknown;
  readonly cause?: unknown;
  readonly errors?: unknown;
} {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.name === "string" && typeof candidate.message === "string";
}

function serializeErrorInternal(
  error: unknown,
  depth: number,
  seen: WeakSet<object>,
): SerializedError | undefined {
  if (error instanceof Error || isErrorLikeObject(error)) {
    if (seen.has(error)) return { name: error.name, message: "[circular]" };
    seen.add(error);
    try {
      const rawCode = "code" in error ? error.code : undefined;
      const code =
        typeof rawCode === "string"
          ? redactBearerText(rawCode)
          : typeof rawCode === "number"
            ? rawCode
            : undefined;
      const stack = typeof error.stack === "string" ? redactBearerText(error.stack) : undefined;
      const cause =
        depth < MAX_ERROR_DEPTH && "cause" in error && error.cause !== undefined
          ? serializeErrorInternal(error.cause, depth + 1, seen)
          : undefined;
      const rawErrors = "errors" in error && Array.isArray(error.errors) ? error.errors : undefined;
      const errors =
        depth < MAX_ERROR_DEPTH && rawErrors !== undefined && rawErrors.length > 0
          ? rawErrors
              .slice(0, MAX_AGGREGATE_ERRORS)
              .map((entry) => serializeErrorInternal(entry, depth + 1, seen))
              .filter((entry): entry is SerializedError => entry !== undefined)
          : undefined;
      return {
        name: error.name,
        message: redactBearerText(error.message),
        ...(code === undefined ? {} : { code }),
        ...(stack === undefined ? {} : { stack }),
        ...(cause === undefined ? {} : { cause }),
        ...(errors === undefined || errors.length === 0 ? {} : { errors }),
      };
    } finally {
      seen.delete(error);
    }
  }
  if (typeof error === "string") return { name: "Error", message: redactBearerText(error) };
  if (error === undefined || error === null) return undefined;
  return { name: "Error", message: redactBearerText(String(error)) };
}

export function serializeError(error: unknown): SerializedError | undefined {
  return serializeErrorInternal(error, 0, new WeakSet<object>());
}

export function createTraceId(): TraceId {
  return crypto.randomUUID() as TraceId;
}

export function isTraceId(value: unknown): value is TraceId {
  return typeof value === "string" && traceIdPattern.test(value);
}

export function allowsLogLevel(configured: LogLevel, candidate: LogLevel): boolean {
  return priorities[candidate] <= priorities[configured];
}

export function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === "string" && logLevels.includes(value as LogLevel);
}

export function isCredentialKey(key: string): boolean {
  return credentialKeyPattern.test(key);
}

function sanitize(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === "string") {
    return bearerValueTestPattern.test(value) ? "[redacted]" : value;
  }
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return value;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value === "undefined" || typeof value === "function" || typeof value === "symbol") {
    return undefined;
  }
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) return serializeErrorInternal(value, 0, seen);
  if (typeof value === "object") {
    if (seen.has(value)) return "[circular]";
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map((item) => sanitize(item, seen));
      }
      const result: Record<string, unknown> = {};
      for (const [key, nested] of Object.entries(value)) {
        if (isCredentialKey(key)) continue;
        const safe = sanitize(nested, seen);
        if (safe !== undefined) result[key] = safe;
      }
      return result;
    } finally {
      seen.delete(value);
    }
  }
  return String(value);
}

/**
 * Removes only known credentials from caller-supplied context. It deliberately
 * keeps normal local debugging material such as query, paths and native output.
 */
export function sanitizeLogContext(context: LogContext | undefined): LogContext | undefined {
  if (context === undefined) return undefined;
  const sanitized = sanitize(context, new WeakSet<object>());
  if (typeof sanitized !== "object" || sanitized === null || Array.isArray(sanitized))
    return undefined;
  return sanitized as LogContext;
}

export function pickCorrelation(context: LogContext): LogCorrelation {
  return {
    ...(isTraceId(context.traceId) ? { traceId: context.traceId } : {}),
    ...(typeof context.requestId === "string" ? { requestId: context.requestId } : {}),
    ...(typeof context.operationId === "string" ? { operationId: context.operationId } : {}),
    ...(typeof context.preparationId === "string" ? { preparationId: context.preparationId } : {}),
    ...(typeof context.nativeRunId === "string" ? { nativeRunId: context.nativeRunId } : {}),
    ...(typeof context.invocationId === "string" ? { invocationId: context.invocationId } : {}),
  };
}
