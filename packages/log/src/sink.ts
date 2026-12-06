import {
  allowsLogLevel,
  CORRELATION_RELATION_FIELDS,
  isTraceId,
  type LogLevel,
  type TraceId,
} from "./context.js";
import { createLogRecord, type LogEventInput, type LogRecord } from "./record.js";

const MAX_DEBUG_TRACES = 256;
const MAX_DEBUG_RELATIONS = 1_024;

export interface LogSink {
  write(record: LogRecord): void | Promise<void>;
}

export interface LogEmitter {
  emit(input: LogEventInput): void;
}

export const noopEmitter: LogEmitter = Object.freeze({ emit: () => undefined });

export class MemoryLogSink implements LogSink {
  readonly records: LogRecord[] = [];

  write(record: LogRecord): void {
    this.records.push(record);
  }
}

/** Adapts an arbitrary record input to a sink without allowing sink failures to affect work. */
export class SinkLogEmitter implements LogEmitter {
  constructor(private readonly sink: LogSink) {}

  emit(input: LogEventInput): void {
    try {
      const result = this.sink.write(createLogRecord(input));
      if (result instanceof Promise) void result.catch(() => undefined);
    } catch {
      // Logging must never change the caller's business result.
    }
  }
}

export class FilteredLogEmitter implements LogEmitter {
  constructor(
    private readonly minimumLevel: LogLevel,
    private readonly delegate: LogEmitter,
  ) {}

  emit(input: LogEventInput): void {
    if (allowsLogLevel(this.minimumLevel, input.level)) this.delegate.emit(input);
  }
}

function addBounded(set: Set<string>, value: string, maxSize: number): void {
  if (set.has(value)) return;
  if (set.size >= maxSize) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(value);
}

function extractTraceId(input: LogEventInput): TraceId | undefined {
  if (isTraceId(input.traceId)) return input.traceId;
  const nested = input.context?.traceId;
  return isTraceId(nested) ? nested : undefined;
}

function extractRelationValue(
  input: LogEventInput,
  field: (typeof CORRELATION_RELATION_FIELDS)[number],
): string | undefined {
  const direct = input[field];
  if (typeof direct === "string") return direct;
  const nested = input.context?.[field];
  return typeof nested === "string" ? nested : undefined;
}

/**
 * Selects a request's already-authenticated debug override without globally
 * enabling debug for an otherwise info-level Backend daemon. Relation keys are
 * remembered in bounded FIFO sets so later preparation/native lifecycle records
 * retain the same collection level, while a record from another trace is never
 * made detailed merely because it exists in the same process.
 */
export class TraceDetailLogEmitter implements LogEmitter {
  private readonly debugTraces = new Set<string>();
  private readonly debugRelations = new Set<string>();

  constructor(
    private readonly minimumLevel: LogLevel,
    private readonly delegate: LogEmitter,
  ) {}

  emit(input: LogEventInput): void {
    // Fast path: 99.9% of steady-state daemon emits have no debug override or active debug traces.
    if (
      input.diagnosticLevel !== "debug" &&
      this.debugTraces.size === 0 &&
      this.debugRelations.size === 0
    ) {
      if (allowsLogLevel(this.minimumLevel, input.level)) {
        this.delegate.emit(input);
      }
      return;
    }

    const traceId = extractTraceId(input);
    const directDebug =
      traceId !== undefined && (input.diagnosticLevel === "debug" || this.debugTraces.has(traceId));

    let relatedDebug = false;
    if (traceId === undefined && this.debugRelations.size > 0) {
      for (const field of CORRELATION_RELATION_FIELDS) {
        const value = extractRelationValue(input, field);
        if (value !== undefined && this.debugRelations.has(`${field}:${value}`)) {
          relatedDebug = true;
          break;
        }
      }
    }

    if (directDebug) {
      addBounded(this.debugTraces, traceId, MAX_DEBUG_TRACES);
    }
    if (directDebug || relatedDebug) {
      for (const field of CORRELATION_RELATION_FIELDS) {
        const value = extractRelationValue(input, field);
        if (value !== undefined) {
          addBounded(this.debugRelations, `${field}:${value}`, MAX_DEBUG_RELATIONS);
        }
      }
    }
    if (allowsLogLevel(this.minimumLevel, input.level) || directDebug || relatedDebug) {
      this.delegate.emit(input);
    }
  }
}

/** Adds an internal collection override without making it part of a log record. */
export function withDiagnosticLevel(
  delegate: LogEmitter,
  diagnosticLevel: "debug" | undefined,
): LogEmitter {
  if (diagnosticLevel === undefined) return delegate;
  return Object.freeze({
    emit(input: LogEventInput): void {
      delegate.emit({ ...input, diagnosticLevel });
    },
  });
}

export class FanoutLogSink implements LogSink {
  constructor(private readonly sinks: readonly LogSink[]) {}

  write(record: LogRecord): void {
    for (const sink of this.sinks) {
      try {
        const result = sink.write(record);
        if (result instanceof Promise) void result.catch(() => undefined);
      } catch {
        // Each destination is independently best-effort.
      }
    }
  }
}
