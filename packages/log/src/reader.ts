/* eslint-disable no-await-in-loop -- Traverse and read bounded log files in order; prune oldest files first. */
import { lstat, readdir, readFile, unlink } from "node:fs/promises";
import { join, relative } from "node:path";

import { isLogLevel, isTraceId, type LogLevel, type TraceId } from "./context.js";
import type { LogRecord } from "./record.js";
import { hasCode } from "./sinks/safety.js";

const MAX_FILE_BYTES = 1_048_576;
export const DEFAULT_MAX_RECORDS = 100;
const DEFAULT_RETENTION_DAYS = 14;
const DEFAULT_RETENTION_FILES = 1_000;
const DEFAULT_RETENTION_BYTES = 20 * 1_024 * 1_024;
const MANAGED_LOG_FILE_PATTERN = /^(.+\.jsonl)(?:\.(\d+))?$/;

export interface ReadManagedLogsOptions {
  readonly rootDirectory: string;
  readonly source?: string;
  readonly traceId?: TraceId;
  readonly level?: LogLevel;
  readonly limit?: number;
  /** Synchronously observes each valid record before result filtering/windowing. */
  readonly onRecord?: (record: LogRecord) => void;
}

export interface ManagedLogReadResult {
  readonly records: readonly LogRecord[];
  readonly missing: readonly string[];
  readonly truncated: boolean;
}

export interface PruneManagedLogsOptions {
  readonly rootDirectory: string;
  readonly now?: number;
  readonly maxAgeDays?: number;
  readonly maxFiles?: number;
  readonly maxBytes?: number;
}

export interface PruneManagedLogsResult {
  readonly deletedFiles: number;
  readonly deletedBytes: number;
}

interface ManagedFile {
  readonly path: string;
  readonly relativePath: string;
  readonly basePath: string;
  readonly rotationIndex: number;
  readonly size: number;
  readonly modifiedMs: number;
}

export class RingBuffer<T> {
  private readonly items: (T | undefined)[];
  private head = 0;
  private count = 0;
  truncated = false;

  constructor(private readonly capacity: number) {
    this.items = new Array<T | undefined>(capacity);
  }

  push(item: T): void {
    if (this.count < this.capacity) {
      this.items[(this.head + this.count) % this.capacity] = item;
      this.count += 1;
      return;
    }
    this.items[this.head] = item;
    this.head = (this.head + 1) % this.capacity;
    this.truncated = true;
  }

  toArray(): T[] {
    const result: T[] = new Array<T>(this.count);
    for (let i = 0; i < this.count; i += 1) {
      result[i] = this.items[(this.head + i) % this.capacity]!;
    }
    return result;
  }
}

export function compareIsoTime(left: LogRecord, right: LogRecord): number {
  return left.time < right.time ? -1 : left.time > right.time ? 1 : 0;
}

function compareManagedFiles(left: ManagedFile, right: ManagedFile): number {
  if (left.modifiedMs !== right.modifiedMs) return left.modifiedMs - right.modifiedMs;
  // When rotations share a millisecond timestamp, higher rotation numbers
  // (.5, .4, ..., .1) are older than the active .jsonl file (0).
  if (left.basePath === right.basePath && left.rotationIndex !== right.rotationIndex) {
    return right.rotationIndex - left.rotationIndex;
  }
  return left.relativePath < right.relativePath
    ? -1
    : left.relativePath > right.relativePath
      ? 1
      : 0;
}

function record(value: unknown): value is LogRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.time === "string" &&
    typeof candidate.source === "string" &&
    typeof candidate.message === "string" &&
    isLogLevel(candidate.level) &&
    (candidate.traceId === undefined || isTraceId(candidate.traceId))
  );
}

async function listManagedFiles(rootDirectory: string): Promise<ManagedFile[]> {
  const files: ManagedFile[] = [];
  async function visit(directory: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true }).catch((error: unknown) => {
      if (hasCode(error, "ENOENT")) return [];
      throw error;
    });
    const subdirectories: string[] = [];
    const candidates: {
      readonly path: string;
      readonly baseName: string;
      readonly rotationIndex: number;
    }[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        subdirectories.push(path);
        continue;
      }
      if (!entry.isFile()) continue;
      const match = MANAGED_LOG_FILE_PATTERN.exec(entry.name);
      if (match === null) continue;
      candidates.push({
        path,
        baseName: match[1]!,
        rotationIndex: match[2] === undefined ? 0 : Number.parseInt(match[2], 10),
      });
    }
    if (candidates.length > 0) {
      const stats = await Promise.all(
        candidates.map((candidate) =>
          lstat(candidate.path).catch((error: unknown) => {
            if (hasCode(error, "ENOENT")) return undefined;
            throw error;
          }),
        ),
      );
      for (let i = 0; i < candidates.length; i += 1) {
        const info = stats[i];
        if (info === undefined || info.isSymbolicLink() || !info.isFile()) continue;
        const candidate = candidates[i]!;
        const relativePath = relative(rootDirectory, candidate.path);
        files.push({
          path: candidate.path,
          relativePath,
          basePath: relative(rootDirectory, join(directory, candidate.baseName)),
          rotationIndex: candidate.rotationIndex,
          size: info.size,
          modifiedMs: info.mtimeMs,
        });
      }
    }
    for (const subdirectory of subdirectories) {
      await visit(subdirectory);
    }
  }
  const root = await lstat(rootDirectory).catch((error: unknown) => {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  });
  if (root === undefined) return files;
  if (!root.isDirectory() || root.isSymbolicLink()) throw new Error("Managed log root is unsafe.");
  await visit(rootDirectory);
  return files;
}

export async function readManagedLogs(
  options: ReadManagedLogsOptions,
): Promise<ManagedLogReadResult> {
  const limit = options.limit ?? DEFAULT_MAX_RECORDS;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000)
    throw new RangeError("Log limit must be between 1 and 1000.");
  const missing = new Set<string>();
  let files: ManagedFile[];
  try {
    files = await listManagedFiles(options.rootDirectory);
  } catch {
    return { records: [], missing: ["log-root-unavailable"], truncated: false };
  }
  if (files.length === 0) return { records: [], missing: ["log-files-missing"], truncated: false };
  const records = new RingBuffer<LogRecord>(limit);
  for (const file of files.sort(compareManagedFiles)) {
    if (file.size > MAX_FILE_BYTES) {
      missing.add(`log-file-oversized:${file.relativePath}`);
      continue;
    }
    let text: string;
    try {
      text = await readFile(file.path, "utf8");
    } catch {
      missing.add(`log-file-unreadable:${file.relativePath}`);
      continue;
    }
    const lines = text.split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!;
      if (line.length === 0) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        if (!record(parsed)) {
          missing.add(`log-record-invalid:${file.relativePath}`);
          continue;
        }
        options.onRecord?.(parsed);
        if (options.source !== undefined && parsed.source !== options.source) continue;
        if (options.traceId !== undefined && parsed.traceId !== options.traceId) continue;
        if (options.level !== undefined && parsed.level !== options.level) continue;
        records.push(parsed);
      } catch {
        if (index !== lines.length - 1) missing.add(`log-file-corrupt:${file.relativePath}`);
      }
    }
  }
  return {
    records: records.toArray().sort(compareIsoTime),
    missing: [...missing],
    truncated: records.truncated,
  };
}

/** Deletes only safe `.jsonl` files discovered below the managed log root. */
export async function pruneManagedLogs(
  options: PruneManagedLogsOptions,
): Promise<PruneManagedLogsResult> {
  const now = options.now ?? Date.now();
  const maxAgeMs = (options.maxAgeDays ?? DEFAULT_RETENTION_DAYS) * 86_400_000;
  const maxFiles = options.maxFiles ?? DEFAULT_RETENTION_FILES;
  const maxBytes = options.maxBytes ?? DEFAULT_RETENTION_BYTES;
  const files = await listManagedFiles(options.rootDirectory);
  let totalBytes = files.reduce((total, file) => total + file.size, 0);
  let retained = files.length;
  let deletedFiles = 0;
  let deletedBytes = 0;
  for (const file of [...files].sort(compareManagedFiles)) {
    const expired = now - file.modifiedMs > maxAgeMs;
    const overLimit = retained > maxFiles || totalBytes > maxBytes;
    if (!expired && !overLimit) continue;
    const removed = await unlink(file.path).then(
      () => true,
      (error: unknown) => {
        if (hasCode(error, "ENOENT")) return false;
        throw error;
      },
    );
    // Whether this process or a concurrent pruner removed the file, it is no
    // longer present in the retention budget.
    retained -= 1;
    totalBytes -= file.size;
    if (!removed) continue;
    deletedFiles += 1;
    deletedBytes += file.size;
  }
  return { deletedFiles, deletedBytes };
}
