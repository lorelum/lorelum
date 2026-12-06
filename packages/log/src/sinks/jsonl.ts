import { constants } from "node:fs";
import { lstat, open, rename, unlink, type FileHandle } from "node:fs/promises";
import { dirname } from "node:path";

import { serializeLogRecord, type LogRecord } from "../record.js";
import type { LogSink } from "../sink.js";
import {
  hasCode,
  inspectAndTightenHandle,
  ManagedLogLocationError,
  openFailureReason,
  walkManagedLocation,
  type UnsafeTargetReason,
} from "./safety.js";

const APPEND_FLAGS = constants.O_APPEND | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0);
const LOCK_FLAGS =
  constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
/** Rotate below reader's 1 MiB MAX_FILE_BYTES so daily/session logs always stay readable. */
const MAX_SEGMENT_BYTES = 950_000;
const MAX_ROTATED_FILES = 5;
const ROTATE_LOCK_STALE_MS = 5_000;
const ROTATE_LOCK_WAIT_ATTEMPTS = 20;
const ROTATE_LOCK_RETRY_MS = 10;

export type JsonlFileSinkFailureCategory = UnsafeTargetReason | "write-failed";

/** Why one invocation's diagnostic records were not persisted, for the current-run notice. */
export interface JsonlFileSinkFailure {
  readonly category: JsonlFileSinkFailureCategory;
  readonly path: string;
  readonly detail?: string;
}

function failureFrom(error: unknown, path: string): JsonlFileSinkFailure {
  if (error instanceof ManagedLogLocationError) {
    return { category: error.reason, path: error.path };
  }
  const detail =
    typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
      ? error.code
      : String(error);
  return { category: "write-failed", path, detail };
}

/** A best-effort append-only JSONL sink for one managed segment file. */
export class JsonlFileSink implements LogSink {
  private disabled = false;
  private queue: Promise<void> = Promise.resolve();
  private sinkFailure: JsonlFileSinkFailure | undefined;

  constructor(
    readonly path: string,
    private readonly rootDirectory = dirname(path),
    private readonly trustedDirectory = dirname(rootDirectory),
  ) {}

  /** The first failure that disabled this sink, read after `close()` for the invocation notice. */
  get failure(): JsonlFileSinkFailure | undefined {
    return this.sinkFailure;
  }

  /**
   * Structurally gates the trusted directory (never tightened) and verifies —
   * or safely tightens — every managed segment below it down to the segment
   * directory, creating missing segments private. Unsafe segments reject with
   * a typed ManagedLogLocationError instead of being touched.
   */
  private async prepareLocation(): Promise<void> {
    await walkManagedLocation(this.trustedDirectory, dirname(this.path));
  }

  write(record: LogRecord): Promise<void> {
    if (this.disabled) return Promise.resolve();
    const operation = this.queue.then(async () => {
      if (this.disabled) return;
      try {
        // Verify on every write so a replaced managed segment cannot be
        // followed after a successful startup.
        await this.prepareLocation();
        await this.appendRecord(record);
      } catch (error) {
        this.disabled = true;
        // Keep the first failure: with one managed location it is the root
        // cause of this run's missing evidence.
        this.sinkFailure ??= failureFrom(error, this.path);
      }
    });
    this.queue = operation.catch(() => undefined);
    return operation;
  }

  private async openVerifiedHandle(): Promise<{
    readonly handle: FileHandle;
    readonly created: boolean;
    readonly size: number;
  }> {
    if (constants.O_NOFOLLOW === undefined) {
      const existing = await lstat(this.path).catch((error: unknown) => {
        if (hasCode(error, "ENOENT")) return undefined;
        throw error;
      });
      if (existing !== undefined && existing.isSymbolicLink()) {
        throw new ManagedLogLocationError("symlink", this.path);
      }
    }
    let handle = await open(this.path, APPEND_FLAGS).catch(async (error: unknown) => {
      if (!hasCode(error, "ENOENT")) {
        throw new ManagedLogLocationError(await openFailureReason(this.path, error), this.path);
      }
      return undefined;
    });
    let created = false;
    if (handle === undefined) {
      try {
        handle = await open(this.path, APPEND_FLAGS | constants.O_CREAT, 0o600);
        created = true;
      } catch (error) {
        throw new ManagedLogLocationError(await openFailureReason(this.path, error), this.path);
      }
    }
    try {
      // A segment this process created is set to the intended mode regardless
      // of umask on platforms with mode semantics; an existing one is verified
      // and tightened on the same descriptor the record is written through.
      if (created && process.platform !== "win32") await handle.chmod(0o600);
      const { verdict, size } = await inspectAndTightenHandle(handle, "file");
      if (verdict.verdict === "unsafe") {
        throw new ManagedLogLocationError(verdict.reason, this.path);
      }
      return { handle, created, size };
    } catch (error) {
      await handle.close().catch(() => undefined);
      throw error;
    }
  }

  private async tryAcquireRotateLock(): Promise<(() => Promise<void>) | undefined> {
    const lockPath = `${this.path}.rotate.lock`;
    for (let attempt = 0; attempt < ROTATE_LOCK_WAIT_ATTEMPTS; attempt += 1) {
      try {
        // eslint-disable-next-line no-await-in-loop -- bounded wait for sibling rotation to finish
        const lock = await open(lockPath, LOCK_FLAGS, 0o600);
        // eslint-disable-next-line no-await-in-loop -- close newly created lock handle immediately
        await lock.close().catch(() => undefined);
        return async () => {
          await unlink(lockPath).catch(() => undefined);
        };
      } catch (error) {
        if (!hasCode(error, "EEXIST")) return undefined;
        // eslint-disable-next-line no-await-in-loop -- stale lock check on EEXIST
        const info = await lstat(lockPath).catch(() => undefined);
        if (
          info !== undefined &&
          !info.isSymbolicLink() &&
          info.isFile() &&
          Date.now() - info.mtimeMs >= ROTATE_LOCK_STALE_MS
        ) {
          // eslint-disable-next-line no-await-in-loop -- remove stale lockfile
          await unlink(lockPath).catch(() => undefined);
          continue;
        }
        if (attempt + 1 < ROTATE_LOCK_WAIT_ATTEMPTS) {
          // eslint-disable-next-line no-await-in-loop -- wait briefly for sibling rotator to finish
          await new Promise<void>((done) => setTimeout(done, ROTATE_LOCK_RETRY_MS));
        }
      }
    }
    return undefined;
  }

  private async assertSafeBackupSlot(slotPath: string): Promise<void> {
    const info = await lstat(slotPath).catch((error: unknown) => {
      if (hasCode(error, "ENOENT")) return undefined;
      throw error;
    });
    if (info === undefined) return;
    if (info.isSymbolicLink()) throw new ManagedLogLocationError("symlink", slotPath);
    if (!info.isFile()) throw new ManagedLogLocationError("wrong-type", slotPath);
  }

  private async rotateIfOversized(nextBytes: number): Promise<void> {
    const release = await this.tryAcquireRotateLock();
    if (release === undefined) return;
    try {
      // Re-check size under the lock so two processes crossing the threshold
      // simultaneously never shift a freshly rotated file twice.
      const current = await lstat(this.path).catch((error: unknown) => {
        if (hasCode(error, "ENOENT")) return undefined;
        throw error;
      });
      if (
        current === undefined ||
        current.isSymbolicLink() ||
        !current.isFile() ||
        current.nlink !== 1 ||
        current.size === 0 ||
        current.size + nextBytes <= MAX_SEGMENT_BYTES
      ) {
        return;
      }
      for (let index = MAX_ROTATED_FILES; index >= 1; index -= 1) {
        const source = index === 1 ? this.path : `${this.path}.${index - 1}`;
        const destination = `${this.path}.${index}`;
        // eslint-disable-next-line no-await-in-loop -- verify each backup slot before modifying it
        await this.assertSafeBackupSlot(destination);
        if (index === MAX_ROTATED_FILES) {
          // eslint-disable-next-line no-await-in-loop -- rotate oldest backup first
          await unlink(destination).catch((error: unknown) => {
            if (!hasCode(error, "ENOENT")) throw error;
          });
        }
        // eslint-disable-next-line no-await-in-loop -- ordered backup shift
        await rename(source, destination).catch((error: unknown) => {
          if (!hasCode(error, "ENOENT")) throw error;
        });
      }
    } finally {
      await release();
    }
  }

  private async appendRecord(record: LogRecord): Promise<void> {
    const serialized = serializeLogRecord(record);
    const nextBytes = Buffer.byteLength(serialized, "utf8");
    let opened = await this.openVerifiedHandle();
    for (
      let attempt = 0;
      attempt < 2 &&
      !opened.created &&
      opened.size > 0 &&
      opened.size + nextBytes > MAX_SEGMENT_BYTES;
      attempt += 1
    ) {
      // eslint-disable-next-line no-await-in-loop -- close, serialize rotation, and reopen fresh segment
      await opened.handle.close().catch(() => undefined);
      // eslint-disable-next-line no-await-in-loop -- wait for or perform rotation
      await this.rotateIfOversized(nextBytes);
      // eslint-disable-next-line no-await-in-loop -- reopen verified segment after rotation
      opened = await this.openVerifiedHandle();
    }
    try {
      await opened.handle.writeFile(serialized, "utf8");
    } finally {
      await opened.handle.close();
    }
  }

  async close(): Promise<void> {
    await this.queue;
  }
}
