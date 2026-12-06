import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { UpdateChannel } from "./version-catalog.js";

export const UPDATE_SUCCESS_TTL_MS = 60 * 60 * 1_000;
export const UPDATE_FAILURE_COOLDOWN_MS = 15 * 60 * 1_000;

export interface UpdateCheckKey {
  readonly channel: UpdateChannel;
  readonly target: string;
  readonly currentVersion: string;
}

export interface AutoUpdateState {
  /** undefined means no fresh successful check; null is a fresh check with no candidate. */
  readReady(key: UpdateCheckKey, now: number): string | null | undefined;
  reserveCheck(key: UpdateCheckKey, now: number, token: string): boolean;
  reservationMatches(key: UpdateCheckKey, token: string): boolean;
  finishCheck(
    key: UpdateCheckKey,
    token: string,
    candidateVersion: string | null,
    checkedAt: number,
  ): boolean;
  failCheck(key: UpdateCheckKey, token: string, failedAt: number): boolean;
  claimNotice(currentVersion: string, targetVersion: string, claimedAt: number): boolean;
  close(): void;
}

interface StoredCheckEntry {
  checkedAt: number | null;
  nextCheckAt: number;
  candidateVersion: string | null;
  reservationToken: string | null;
}

interface StoredUpdateDocument {
  schemaVersion: 1;
  checks: Record<string, StoredCheckEntry>;
  notified: Record<string, number>;
}

const MAX_STATE_BYTES = 64 * 1024;
const STATE_FILENAME = "updates.json";
const LOCK_FILENAME = "updates.json.lock";
const STALE_LOCK_MS = 10_000;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function checkKeyString(key: UpdateCheckKey): string {
  return `${key.channel}\0${key.target}\0${key.currentVersion}`;
}

function noticeKeyString(currentVersion: string, targetVersion: string): string {
  return `${currentVersion}\0${targetVersion}`;
}

function emptyDocument(): StoredUpdateDocument {
  return { schemaVersion: 1, checks: {}, notified: {} };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function parseDocument(raw: string): StoredUpdateDocument {
  const parsed: unknown = JSON.parse(raw);
  if (!isPlainObject(parsed)) throw new Error("update state is not a JSON object");
  if (parsed.schemaVersion !== 1) throw new Error("update state schema version is not recognized");
  if (!isPlainObject(parsed.checks) || !isPlainObject(parsed.notified)) {
    throw new Error("update state shape is invalid");
  }
  const checks: Record<string, StoredCheckEntry> = {};
  for (const [k, entry] of Object.entries(parsed.checks)) {
    if (
      !isPlainObject(entry) ||
      (entry.checkedAt !== null && !isFiniteInt(entry.checkedAt)) ||
      !isFiniteInt(entry.nextCheckAt) ||
      (entry.candidateVersion !== null && typeof entry.candidateVersion !== "string") ||
      (entry.reservationToken !== null && typeof entry.reservationToken !== "string")
    ) {
      throw new Error("update state check entry is invalid");
    }
    checks[k] = {
      checkedAt: entry.checkedAt,
      nextCheckAt: entry.nextCheckAt,
      candidateVersion: entry.candidateVersion,
      reservationToken: entry.reservationToken,
    };
  }
  const notified: Record<string, number> = {};
  for (const [k, claimedAt] of Object.entries(parsed.notified)) {
    if (!isFiniteInt(claimedAt)) throw new Error("update state notified entry is invalid");
    notified[k] = claimedAt;
  }
  return { schemaVersion: 1, checks, notified };
}

function readDocumentSync(path: string): StoredUpdateDocument {
  let fd: number;
  try {
    fd = openSync(path, READ_FLAGS);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return emptyDocument();
    throw error;
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_STATE_BYTES) {
      throw new Error("update state file is invalid or oversized");
    }
    const raw = readFileSync(fd, "utf8");
    return parseDocument(raw);
  } finally {
    closeSync(fd);
  }
}

function writeDocumentAtomicSync(
  rootDirectory: string,
  path: string,
  doc: StoredUpdateDocument,
): void {
  mkdirSync(rootDirectory, { recursive: true, mode: 0o700 });
  const tempPath = join(rootDirectory, `${STATE_FILENAME}.${process.pid}.${randomUUID()}.tmp`);
  const serialized = `${JSON.stringify(doc)}\n`;
  if (Buffer.byteLength(serialized, "utf8") > MAX_STATE_BYTES) {
    throw new Error("update state exceeds size limit");
  }
  const fd = openSync(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    writeFileSync(fd, serialized, "utf8");
  } catch (error) {
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
    try {
      unlinkSync(tempPath);
    } catch {
      // ignore
    }
    throw error;
  }
  closeSync(fd);
  try {
    renameSync(tempPath, path);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // ignore
    }
    throw error;
  }
}

/** Non-blocking O_EXCL lockfile around JSON mutations; clears abandoned locks older than 10s. */
function acquireMutationLock(rootDirectory: string): (() => void) | undefined {
  mkdirSync(rootDirectory, { recursive: true, mode: 0o700 });
  const lockPath = join(rootDirectory, LOCK_FILENAME);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(
        lockPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        0o600,
      );
      closeSync(fd);
      return () => {
        try {
          unlinkSync(lockPath);
        } catch {
          // ignore
        }
      };
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
      if (attempt === 0) {
        try {
          const info = lstatSync(lockPath);
          if (info.isFile() && Date.now() - info.mtimeMs >= STALE_LOCK_MS) {
            unlinkSync(lockPath);
            continue;
          }
        } catch {
          // Contended or already unlinked; fall through as busy.
        }
      }
      return undefined;
    }
  }
  return undefined;
}

/** Opens the user's private JSON update state. Unknown or damaged files are never overwritten. */
export async function openUpdateState(rootDirectory: string): Promise<AutoUpdateState> {
  const path = join(rootDirectory, STATE_FILENAME);
  // Validate eagerly on open so damaged/unknown schema files are rejected before any mutation.
  readDocumentSync(path);

  const readLatest = () => readDocumentSync(path);
  const mutate = (
    operation: (doc: StoredUpdateDocument) => {
      readonly changed: boolean;
      readonly result: boolean;
    },
  ): boolean => {
    const release = acquireMutationLock(rootDirectory);
    if (release === undefined) return false;
    try {
      const doc = readLatest();
      const { changed, result } = operation(doc);
      if (changed) writeDocumentAtomicSync(rootDirectory, path, doc);
      return result;
    } finally {
      release();
    }
  };

  return {
    readReady(key, now) {
      const row = readLatest().checks[checkKeyString(key)];
      if (row === undefined) return undefined;
      if (
        row.checkedAt === null ||
        now < row.checkedAt ||
        now - row.checkedAt >= UPDATE_SUCCESS_TTL_MS
      ) {
        return undefined;
      }
      return row.candidateVersion;
    },

    reserveCheck(key, now, token) {
      return mutate((doc) => {
        const k = checkKeyString(key);
        const existing = doc.checks[k];
        if (existing !== undefined && now < existing.nextCheckAt) {
          return { changed: false, result: false };
        }
        doc.checks[k] = {
          checkedAt: existing?.checkedAt ?? null,
          nextCheckAt: now + UPDATE_FAILURE_COOLDOWN_MS,
          candidateVersion: existing?.candidateVersion ?? null,
          reservationToken: token,
        };
        return { changed: true, result: true };
      });
    },

    reservationMatches(key, token) {
      return readLatest().checks[checkKeyString(key)]?.reservationToken === token;
    },

    finishCheck(key, token, candidateVersion, checkedAt) {
      return mutate((doc) => {
        const k = checkKeyString(key);
        const existing = doc.checks[k];
        if (existing === undefined || existing.reservationToken !== token) {
          return { changed: false, result: false };
        }
        doc.checks[k] = {
          checkedAt,
          nextCheckAt: checkedAt + UPDATE_SUCCESS_TTL_MS,
          candidateVersion,
          reservationToken: null,
        };
        return { changed: true, result: true };
      });
    },

    failCheck(key, token, failedAt) {
      return mutate((doc) => {
        const k = checkKeyString(key);
        const existing = doc.checks[k];
        if (existing === undefined || existing.reservationToken !== token) {
          return { changed: false, result: false };
        }
        doc.checks[k] = {
          ...existing,
          nextCheckAt: failedAt + UPDATE_FAILURE_COOLDOWN_MS,
          reservationToken: null,
        };
        return { changed: true, result: true };
      });
    },

    claimNotice(currentVersion, targetVersion, claimedAt) {
      return mutate((doc) => {
        const k = noticeKeyString(currentVersion, targetVersion);
        if (Object.hasOwn(doc.notified, k)) return { changed: false, result: false };
        doc.notified[k] = claimedAt;
        return { changed: true, result: true };
      });
    },

    close() {
      // No persistent handle to close for JSON state.
    },
  };
}

function hasCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}
