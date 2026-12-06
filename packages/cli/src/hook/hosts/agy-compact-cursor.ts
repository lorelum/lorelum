import {
  createSessionService,
  ensureSessionDirectory,
  existingSessionDirectory,
  type SessionRef,
} from "@lorelum/backend/client";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, unlink } from "node:fs/promises";
import { join } from "node:path";

const CURSOR_FILENAME = "compact-cursor.json";
const MAX_CURSOR_BYTES = 512;
const DEFAULT_CHUNK_BYTES = 64 * 1024;
const DEFAULT_ADVANCE_THRESHOLD_BYTES = 256 * 1024;
const DEFAULT_MAX_LINE_BYTES = 1024 * 1024;
const CHECKPOINT_MARKER = Buffer.from('"CHECKPOINT"', "utf8");

export interface AgyCompactCursor {
  readonly offset: number;
  readonly lastCheckpointStep: number;
}

export interface AgyCompactCheckResult {
  readonly needsRecovery: boolean;
  readonly nextCursor?: AgyCompactCursor;
}

export interface AgyCompactTracker {
  check(session: SessionRef, transcriptPath: string): Promise<AgyCompactCheckResult>;
  commit(session: SessionRef, cursor: AgyCompactCursor): Promise<void>;
}

export interface CreateAgyCompactTrackerOptions {
  readonly sessionsDirectory?: string;
  readonly chunkBytes?: number;
  readonly advanceThresholdBytes?: number;
  readonly maxLineBytes?: number;
}

interface ScanResult {
  readonly checkpointStep: number | undefined;
  readonly nextOffset: number;
  readonly truncated: boolean;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseCursor(raw: string): AgyCompactCursor | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    if (!isNonNegativeInteger(record.offset)) return undefined;
    if (
      typeof record.lastCheckpointStep !== "number" ||
      !Number.isSafeInteger(record.lastCheckpointStep) ||
      record.lastCheckpointStep < -1
    ) {
      return undefined;
    }
    return { offset: record.offset, lastCheckpointStep: record.lastCheckpointStep };
  } catch {
    return undefined;
  }
}

function parseCheckpointStep(line: Buffer): number | undefined {
  if (!line.includes(CHECKPOINT_MARKER)) return undefined;
  try {
    const parsed: unknown = JSON.parse(line.toString("utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    if (record.type !== "CHECKPOINT" || !isNonNegativeInteger(record.step_index)) return undefined;
    return record.step_index;
  } catch {
    return undefined;
  }
}

async function scanTranscriptForCheckpoint(
  transcriptPath: string,
  startOffset: number,
  chunkBytes: number,
  maxLineBytes: number,
): Promise<ScanResult> {
  let file: Awaited<ReturnType<typeof open>>;
  try {
    file = await open(transcriptPath, constants.O_RDONLY);
  } catch {
    return { checkpointStep: undefined, nextOffset: startOffset, truncated: false };
  }

  try {
    const info = await file.stat();
    if (!info.isFile()) {
      return { checkpointStep: undefined, nextOffset: startOffset, truncated: false };
    }
    if (info.size === startOffset) {
      return { checkpointStep: undefined, nextOffset: startOffset, truncated: false };
    }

    const truncated = info.size < startOffset;
    let position = truncated ? 0 : startOffset;
    let lastCompleteOffset = position;
    let maxStep: number | undefined;
    let pendingChunks: Buffer[] = [];
    let pendingBytes = 0;
    let lineOverflow = false;
    const buffer = Buffer.allocUnsafe(Math.min(chunkBytes, Math.max(1, info.size - position)));

    while (position < info.size) {
      const toRead = Math.min(buffer.length, info.size - position);
      // eslint-disable-next-line no-await-in-loop -- Sequential bounded-memory chunk scan over transcript bytes.
      const { bytesRead } = await file.read(buffer, 0, toRead, position);
      if (bytesRead <= 0) break;

      const chunk = buffer.subarray(0, bytesRead);
      let segmentStart = 0;

      // Finish any line carried across the previous chunk boundary before checking fast-skip.
      if (pendingBytes > 0 || lineOverflow) {
        const newlineIndex = chunk.indexOf(0x0a, 0);
        if (newlineIndex === -1) {
          if (!lineOverflow) {
            if (pendingBytes + chunk.length <= maxLineBytes) {
              pendingChunks.push(Buffer.from(chunk));
              pendingBytes += chunk.length;
            } else {
              pendingChunks = [];
              pendingBytes = 0;
              lineOverflow = true;
            }
          }
          position += bytesRead;
          continue;
        }
        lastCompleteOffset = position + newlineIndex + 1;
        if (!lineOverflow) {
          const segment = chunk.subarray(0, newlineIndex);
          if (pendingBytes + segment.length <= maxLineBytes) {
            const line = Buffer.concat([...pendingChunks, segment]);
            const step = parseCheckpointStep(line);
            if (step !== undefined) {
              maxStep = maxStep === undefined ? step : Math.max(maxStep, step);
            }
          }
        }
        pendingChunks = [];
        pendingBytes = 0;
        lineOverflow = false;
        segmentStart = newlineIndex + 1;
      }

      // Fast-path chunks that contain no `"CHECKPOINT"` bytes: jump straight to the last newline.
      if (segmentStart < chunk.length && chunk.indexOf(CHECKPOINT_MARKER, segmentStart) === -1) {
        const lastNewline = chunk.lastIndexOf(0x0a);
        if (lastNewline >= segmentStart) {
          lastCompleteOffset = position + lastNewline + 1;
          segmentStart = lastNewline + 1;
        }
        if (segmentStart < chunk.length) {
          const tail = chunk.subarray(segmentStart);
          if (tail.length <= maxLineBytes) {
            pendingChunks.push(Buffer.from(tail));
            pendingBytes = tail.length;
          } else {
            lineOverflow = true;
          }
        }
        position += bytesRead;
        continue;
      }

      while (segmentStart < chunk.length) {
        const newlineIndex = chunk.indexOf(0x0a, segmentStart);
        if (newlineIndex === -1) break;

        lastCompleteOffset = position + newlineIndex + 1;
        const segment = chunk.subarray(segmentStart, newlineIndex);
        if (segment.length <= maxLineBytes) {
          const step = parseCheckpointStep(segment);
          if (step !== undefined) {
            maxStep = maxStep === undefined ? step : Math.max(maxStep, step);
          }
        }
        segmentStart = newlineIndex + 1;
      }

      if (segmentStart < chunk.length) {
        const tail = chunk.subarray(segmentStart);
        if (tail.length <= maxLineBytes) {
          pendingChunks.push(Buffer.from(tail));
          pendingBytes = tail.length;
        } else {
          lineOverflow = true;
        }
      }

      position += bytesRead;
    }

    return { checkpointStep: maxStep, nextOffset: lastCompleteOffset, truncated };
  } catch {
    return { checkpointStep: undefined, nextOffset: startOffset, truncated: false };
  } finally {
    await file.close();
  }
}

/**
 * Lazy transcript checkpoint tracker for Antigravity Main-session compact recovery.
 *
 * Ordinary uncompacted conversations never create a cursor file or session directory.
 * Once a `CHECKPOINT` is recovered, `compact-cursor.json` lives in the existing
 * `~/.lorelum/sessions/agy/<conversationId>/` directory alongside `practice-reads.jsonl`.
 */
export function createAgyCompactTracker(
  options: CreateAgyCompactTrackerOptions = {},
): AgyCompactTracker {
  const sessions = createSessionService(
    options.sessionsDirectory === undefined ? {} : { sessionsDirectory: options.sessionsDirectory },
  );
  const chunkBytes = options.chunkBytes ?? DEFAULT_CHUNK_BYTES;
  const advanceThresholdBytes = options.advanceThresholdBytes ?? DEFAULT_ADVANCE_THRESHOLD_BYTES;
  const maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;

  async function readCursor(session: SessionRef): Promise<AgyCompactCursor | undefined> {
    let directory: string | undefined;
    try {
      directory = await existingSessionDirectory(sessions, session);
    } catch {
      return undefined;
    }
    if (directory === undefined) return undefined;

    let file: Awaited<ReturnType<typeof open>>;
    try {
      file = await open(
        join(directory, CURSOR_FILENAME),
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
      );
    } catch {
      return undefined;
    }
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > MAX_CURSOR_BYTES) return undefined;
      return parseCursor(await file.readFile("utf8"));
    } catch {
      return undefined;
    } finally {
      await file.close();
    }
  }

  async function commit(session: SessionRef, cursor: AgyCompactCursor): Promise<void> {
    const directory = await ensureSessionDirectory(sessions, session);
    const targetPath = join(directory, CURSOR_FILENAME);
    const temporaryPath = join(directory, `compact-cursor.${process.pid}.${randomUUID()}.tmp`);
    const file = await open(temporaryPath, "wx", 0o600);
    try {
      await file.writeFile(`${JSON.stringify(cursor)}\n`, "utf8");
    } catch (error) {
      await file.close().catch(() => {});
      await unlink(temporaryPath).catch(() => {});
      throw error;
    }
    await file.close();
    try {
      await rename(temporaryPath, targetPath);
    } catch (error) {
      await unlink(temporaryPath).catch(() => {});
      throw error;
    }
  }

  return {
    async check(session, transcriptPath) {
      const existing = await readCursor(session);
      const scan = await scanTranscriptForCheckpoint(
        transcriptPath,
        existing?.offset ?? 0,
        chunkBytes,
        maxLineBytes,
      );
      const lastStep = existing !== undefined && !scan.truncated ? existing.lastCheckpointStep : -1;
      if (scan.checkpointStep !== undefined && scan.checkpointStep > lastStep) {
        return {
          needsRecovery: true,
          nextCursor: { offset: scan.nextOffset, lastCheckpointStep: scan.checkpointStep },
        };
      }
      const baseOffset = existing?.offset ?? 0;
      if (
        (existing !== undefined && scan.truncated) ||
        scan.nextOffset - baseOffset >= advanceThresholdBytes
      ) {
        await commit(session, { offset: scan.nextOffset, lastCheckpointStep: lastStep }).catch(
          () => {},
        );
      }
      return { needsRecovery: false };
    },
    commit,
  };
}
