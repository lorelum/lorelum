import { compareIsoTime, DEFAULT_MAX_RECORDS, readManagedLogs, RingBuffer } from "./reader.js";
import type { LogRecord } from "./record.js";
import { CORRELATION_RELATION_FIELDS, type TraceId } from "./context.js";

export interface TraceLogCollection {
  readonly traceId: TraceId;
  /** Records explicitly emitted for this invocation. */
  readonly directRecords: readonly LogRecord[];
  /** Unattributed lifecycle records reached through a selected atomic ID. */
  readonly sharedRecords: readonly LogRecord[];
  readonly missing: readonly string[];
  readonly truncated: boolean;
}

export interface CollectTraceLogsOptions {
  readonly rootDirectory: string;
  readonly traceId: TraceId;
  /** Bounds both the direct result and the managed-root relation scan. */
  readonly limit?: number;
}

function addRelations(record: LogRecord, relations: Set<string>): boolean {
  let added = false;
  for (const field of CORRELATION_RELATION_FIELDS) {
    const value = record[field];
    if (value === undefined) continue;
    const key = `${field}:${value}`;
    if (!relations.has(key)) {
      relations.add(key);
      added = true;
    }
  }
  return added;
}

function matchesRelation(record: LogRecord, relations: ReadonlySet<string>): boolean {
  for (const field of CORRELATION_RELATION_FIELDS) {
    const value = record[field];
    if (value !== undefined && relations.has(`${field}:${value}`)) return true;
  }
  return false;
}

/**
 * Reads one trace from managed logs and follows only anonymous shared lifecycle
 * records by request/operation/preparation/native-run relation. A record owned
 * by another trace is intentionally never traversed or returned.
 */
export async function collectTraceLogs(
  options: CollectTraceLogsOptions,
): Promise<TraceLogCollection> {
  const limit = options.limit ?? DEFAULT_MAX_RECORDS;
  const directBuffer = new RingBuffer<LogRecord>(limit);
  const available = await readManagedLogs({
    rootDirectory: options.rootDirectory,
    limit,
    onRecord(record) {
      if (record.traceId !== options.traceId) return;
      directBuffer.push(record);
    },
  });
  const directRecords = directBuffer.toArray().sort(compareIsoTime);
  const relations = new Set<string>();
  for (const record of directRecords) addRelations(record, relations);

  const shared: LogRecord[] = [];
  if (relations.size > 0) {
    const anonymousCandidates = available.records.filter((record) => record.traceId === undefined);
    const visited = new Set<LogRecord>();
    const seenContent = new Set<string>();
    let changed = true;
    while (changed) {
      changed = false;
      for (const record of anonymousCandidates) {
        if (visited.has(record) || !matchesRelation(record, relations)) continue;
        visited.add(record);
        const identity = JSON.stringify(record);
        if (!seenContent.has(identity)) {
          seenContent.add(identity);
          shared.push(record);
        }
        if (addRelations(record, relations)) changed = true;
      }
    }
  }

  const truncated = directBuffer.truncated || available.truncated;
  const missing = truncated
    ? [...new Set([...available.missing, "trace-log-collection-truncated"])]
    : available.missing;
  return {
    traceId: options.traceId,
    directRecords,
    sharedRecords: shared.sort(compareIsoTime),
    missing,
    truncated,
  };
}
