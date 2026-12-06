/* eslint-disable no-await-in-loop -- Preflight and rotation validate and move private files in order. */
import { constants } from "node:fs";
import { open, readdir, rename, unlink, type FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";

import { createLogRecord, serializeLogRecord, type LogRecord, type LogSink } from "@lorelum/log";

import { BackendError } from "../protocol/errors";
import { checkDirectory, hasCode, statPrivateFile, statPrivateFileInfo } from "./runtime-state";

export const DEFAULT_PRIVATE_JSONL_FILE_BYTES = 65_536;
export const DEFAULT_PRIVATE_JSONL_FILE_COUNT = 2;

export interface PrivateJsonlSinkOptions {
  readonly directory: string;
  readonly fileName?: string;
  readonly maxFileBytes?: number;
  readonly maxFiles?: number;
}

type SinkState = "new" | "ready" | "disabled";

function invalidTarget(cause?: unknown): BackendError {
  return new BackendError("backend.state-invalid", cause === undefined ? undefined : { cause });
}

function isBackendStateInvalid(error: unknown): boolean {
  return error instanceof BackendError && error.code === "backend.state-invalid";
}

function numericSuffix(name: string, stem: string): number | undefined {
  const prefix = `${stem}.`;
  if (!name.startsWith(prefix)) return undefined;
  const suffix = name.slice(prefix.length);
  if (!/^\d+$/.test(suffix)) return undefined;
  const value = Number(suffix);
  return Number.isSafeInteger(value) ? value : undefined;
}

/**
 * A best-effort private JSONL sink for already-declared, JSON-safe events.
 *
 * `preflight()` is the security boundary: an unsafe directory or existing
 * sink file rejects with `backend.state-invalid`. Once preflight succeeds,
 * ordinary write/rotation failures disable this sink and resolve so
 * diagnostics cannot change the backend business result.
 */
export class PrivateJsonlSink implements LogSink {
  private readonly directory: string;
  private readonly fileName: string;
  private readonly maxFileBytes: number;
  private readonly maxFiles: number;
  private readonly path: string;
  private state: SinkState = "new";
  private preflightPromise: Promise<void> | undefined;
  private queue: Promise<void> = Promise.resolve();
  private handle: FileHandle | undefined;
  private handleIno: number | undefined;
  private currentBytes = 0;

  constructor(options: PrivateJsonlSinkOptions) {
    const maxFileBytes = options.maxFileBytes ?? DEFAULT_PRIVATE_JSONL_FILE_BYTES;
    const maxFiles = options.maxFiles ?? DEFAULT_PRIVATE_JSONL_FILE_COUNT;
    if (!Number.isSafeInteger(maxFileBytes) || maxFileBytes < 1) {
      throw new RangeError("maxFileBytes must be a positive safe integer");
    }
    if (!Number.isSafeInteger(maxFiles) || maxFiles < 1) {
      throw new RangeError("maxFiles must be a positive safe integer");
    }
    this.directory = options.directory;
    this.fileName = options.fileName ?? "backend.log";
    this.maxFileBytes = maxFileBytes;
    this.maxFiles = maxFiles;
    this.path = join(this.directory, this.fileName);
  }

  get disabled(): boolean {
    return this.state === "disabled";
  }

  get currentPath(): string {
    return this.path;
  }

  /** Perform the security and bounded-retention checks before the first write. */
  async preflight(): Promise<void> {
    if (this.state === "ready" || this.state === "disabled") return;
    this.preflightPromise ??= this.runPreflight();
    await this.preflightPromise;
  }

  /**
   * Queue writes so concurrent lifecycle events each occupy one complete JSON
   * line and rotation cannot interleave with another writer.
   */
  write(record: LogRecord): Promise<void> {
    const operation = this.queue.then(async () => {
      await this.preflight();
      if (this.state === "disabled") return;
      try {
        let serialized = serializeLogRecord(record);
        let bytes = Buffer.byteLength(serialized, "utf8");
        if (bytes > this.maxFileBytes) {
          serialized = serializeLogRecord(createLogRecord(record, { maxBytes: this.maxFileBytes }));
          bytes = Buffer.byteLength(serialized, "utf8");
          if (bytes > this.maxFileBytes) return;
        }
        await this.writeSerialized(serialized, bytes);
      } catch (error) {
        if (isBackendStateInvalid(error)) throw error;
        await this.closeHandle();
        this.state = "disabled";
      }
    });
    this.queue = operation.catch(() => undefined);
    return operation;
  }

  async close(): Promise<void> {
    await this.queue;
    await this.closeHandle();
  }

  private async closeHandle(): Promise<void> {
    const file = this.handle;
    this.handle = undefined;
    this.handleIno = undefined;
    if (file !== undefined) {
      await file.close().catch(() => undefined);
    }
  }

  private async runPreflight(): Promise<void> {
    try {
      await checkDirectory(this.directory, true);
    } catch (error) {
      if (isBackendStateInvalid(error)) throw error;
      throw invalidTarget(error);
    }
    const stem = basename(this.path);
    const entries = await readdir(this.directory).catch((error: unknown) => {
      throw isBackendStateInvalid(error) ? error : invalidTarget(error);
    });

    for (const entry of entries) {
      if (entry === stem) continue;
      const suffix = numericSuffix(entry, stem);
      if (suffix === undefined) continue;
      const filePath = join(this.directory, entry);
      const size = await statPrivateFile(filePath);
      if (size === undefined) continue;
      if (size > this.maxFileBytes) {
        throw invalidTarget(
          new Error(
            `managed rotated log ${filePath} size ${size} exceeds maxFileBytes ${this.maxFileBytes}`,
          ),
        );
      }
      if (suffix < 1 || suffix >= this.maxFiles) await unlink(filePath);
    }

    const currentSize = await statPrivateFile(this.path);
    if (currentSize !== undefined && currentSize > this.maxFileBytes) {
      throw invalidTarget(
        new Error(
          `managed log ${this.path} size ${currentSize} exceeds maxFileBytes ${this.maxFileBytes}`,
        ),
      );
    }
    this.currentBytes = currentSize ?? 0;
    this.state = "ready";
  }

  private rotatedPath(suffix: number): string {
    return `${this.path}.${suffix}`;
  }

  private async ensureHandle(): Promise<FileHandle> {
    if (this.handle !== undefined) return this.handle;
    const flags =
      constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);
    const file = await open(this.path, flags, 0o600);
    try {
      const info = await file.stat();
      this.handle = file;
      this.handleIno = info.ino;
      this.currentBytes = info.size;
      return file;
    } catch (error) {
      await file.close().catch(() => undefined);
      throw error;
    }
  }

  private async writeSerialized(serialized: string, bytes: number): Promise<void> {
    const onDisk = await statPrivateFileInfo(this.path);
    if (onDisk === undefined) {
      await this.closeHandle();
      this.currentBytes = 0;
    } else if (this.handle !== undefined && onDisk.ino !== this.handleIno) {
      await this.closeHandle();
      this.currentBytes = onDisk.size;
    } else if (this.handle === undefined) {
      this.currentBytes = onDisk.size;
    }
    if (this.currentBytes + bytes > this.maxFileBytes) {
      await this.rotate();
      this.currentBytes = 0;
    }
    if (this.currentBytes + bytes > this.maxFileBytes) {
      throw new Error("private diagnostic sink cannot fit event");
    }
    const file = await this.ensureHandle();
    await file.writeFile(serialized, "utf8");
    this.currentBytes += bytes;
  }

  private async rotate(): Promise<void> {
    await this.closeHandle();
    await statPrivateFile(this.path);
    for (let suffix = this.maxFiles - 1; suffix >= 1; suffix -= 1) {
      const target = this.rotatedPath(suffix);
      if ((await statPrivateFile(target)) !== undefined) {
        await unlink(target);
      }
      const source = suffix === 1 ? this.path : this.rotatedPath(suffix - 1);
      if ((await statPrivateFile(source)) === undefined) continue;
      await rename(source, target);
    }
    if (this.maxFiles === 1) {
      await unlink(this.path).catch((error: unknown) => {
        if (!hasCode(error, "ENOENT")) throw error;
      });
    }
  }
}

export async function createPrivateJsonlSink(
  options: PrivateJsonlSinkOptions,
): Promise<PrivateJsonlSink> {
  const sink = new PrivateJsonlSink(options);
  await sink.preflight();
  return sink;
}
