import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile, stat, unlink } from "node:fs/promises";
import { join } from "node:path";

import type { TriggerEvent } from "@lorelum/format/primitives";

import {
  SessionStorageError,
  ensurePrivateSessionDirectory,
  existingPrivateSessionDirectory,
  hasErrorCode,
  readPrivateSessionTextFile,
  splitJsonlLines,
  type SessionRef,
} from "../sessions";
import type { TriggerPracticeOrigin } from "./query";
import {
  phaseTriggerKey,
  type EffectiveDeliveryMode,
  type SessionAuditState,
  type TriggerDowngradeReason,
} from "./state";

export const AUTO_TRIGGERS_FILENAME = "auto-triggers.jsonl";
export const AUTO_TRIGGERS_LOCK_FILENAME = "auto-triggers.lock";
const AUTO_TRIGGERS_RECLAIM_LOCK_FILENAME = "auto-triggers.lock.reclaim";

export type TriggerResetReason = "hint-clear" | "compact";

export interface TriggerAuditRecord {
  readonly schemaVersion: 1;
  readonly type: "trigger";
  readonly at: string;
  readonly hostKey: string;
  readonly sessionId: string;
  readonly practiceId: string;
  readonly contentDigest: string;
  readonly packName: string;
  readonly origin: TriggerPracticeOrigin;
  readonly event?: TriggerEvent;
  readonly matchedPaths?: readonly string[];
  readonly requestedMode: EffectiveDeliveryMode;
  readonly effectiveMode: EffectiveDeliveryMode;
  readonly downgradedReason?: TriggerDowngradeReason;
  readonly charsInjected: number;
}

export interface TriggerResetRecord {
  readonly schemaVersion: 1;
  readonly type: "reset";
  readonly at: string;
  readonly hostKey: string;
  readonly sessionId: string;
  readonly reason: TriggerResetReason;
}

export interface TriggerAuditPhaseSnapshot {
  readonly auditState: Extract<SessionAuditState, "ready" | "unreadable">;
  readonly deliveredKeys: ReadonlySet<string>;
  readonly phaseInjectedChars: number;
}

export interface SessionTriggerLockOptions {
  readonly timeoutMs?: number;
  readonly retryDelayMs?: number;
  readonly staleLockMs?: number;
}

const DEFAULT_LOCK_TIMEOUT_MS = 250;
const DEFAULT_LOCK_RETRY_DELAY_MS = 10;
const DEFAULT_STALE_LOCK_MS = 5_000;
const EFFECTIVE_MODES = new Set<string>(["hint", "inject", "gate"]);
const ORIGINS = new Set<string>(["store", "project"]);
const RESET_REASONS = new Set<string>(["hint-clear", "compact"]);
const ISO_DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isValidIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = value.match(ISO_DATETIME_RE);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return false;
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return false;
  // Reject impossible calendar dates like 2026-02-30 that Date.parse overflows.
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

function parseAuditLine(
  rawLine: string,
  session: SessionRef,
):
  | { readonly type: "reset" }
  | { readonly type: "trigger"; readonly key: string; readonly charsInjected: number }
  | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  if (record.schemaVersion !== 1) return undefined;
  if (record.hostKey !== session.hostKey || record.sessionId !== session.sessionId)
    return undefined;
  if (!isValidIsoTimestamp(record.at)) return undefined;

  if (record.type === "reset") {
    if (typeof record.reason !== "string" || !RESET_REASONS.has(record.reason)) return undefined;
    return { type: "reset" };
  }

  if (record.type === "trigger") {
    if (
      typeof record.practiceId !== "string" ||
      record.practiceId.length === 0 ||
      typeof record.contentDigest !== "string" ||
      record.contentDigest.length === 0 ||
      typeof record.packName !== "string" ||
      record.packName.length === 0 ||
      typeof record.origin !== "string" ||
      !ORIGINS.has(record.origin) ||
      typeof record.requestedMode !== "string" ||
      !EFFECTIVE_MODES.has(record.requestedMode) ||
      typeof record.effectiveMode !== "string" ||
      !EFFECTIVE_MODES.has(record.effectiveMode) ||
      !isNonNegativeSafeInteger(record.charsInjected)
    ) {
      return undefined;
    }
    if (record.effectiveMode !== "inject" && record.charsInjected !== 0) {
      return undefined;
    }
    return {
      type: "trigger",
      key: phaseTriggerKey(record.practiceId, record.contentDigest),
      charsInjected: record.charsInjected,
    };
  }

  return undefined;
}

/** Read current phase dedup keys and injected char sum since the last valid `reset` record. */
export async function readTriggerAuditPhaseSnapshotFromDirectory(
  sessionDirectory: string,
  session: SessionRef,
): Promise<TriggerAuditPhaseSnapshot> {
  try {
    const raw = await readPrivateSessionTextFile(join(sessionDirectory, AUTO_TRIGGERS_FILENAME), {
      strict: true,
    });
    if (raw === undefined) {
      return {
        auditState: "ready",
        deliveredKeys: new Set(),
        phaseInjectedChars: 0,
      };
    }

    const deliveredKeys = new Set<string>();
    let phaseInjectedChars = 0;

    for (const line of splitJsonlLines(raw)) {
      if (line.length === 0) continue;
      const entry = parseAuditLine(line, session);
      if (entry === undefined) continue;
      if (entry.type === "reset") {
        deliveredKeys.clear();
        phaseInjectedChars = 0;
      } else {
        deliveredKeys.add(entry.key);
        phaseInjectedChars += entry.charsInjected;
      }
    }

    return {
      auditState: "ready",
      deliveredKeys,
      phaseInjectedChars,
    };
  } catch {
    return {
      auditState: "unreadable",
      deliveredKeys: new Set(),
      phaseInjectedChars: 0,
    };
  }
}

/** Read current phase audit snapshot without creating session directories or lockfiles. */
export async function readTriggerAuditPhaseSnapshot(
  sessionsDirectory: string,
  session: SessionRef,
): Promise<TriggerAuditPhaseSnapshot> {
  let sessionDirectory: string | undefined;
  try {
    sessionDirectory = await existingPrivateSessionDirectory(sessionsDirectory, session);
  } catch {
    return {
      auditState: "unreadable",
      deliveredKeys: new Set(),
      phaseInjectedChars: 0,
    };
  }
  if (sessionDirectory === undefined) {
    return {
      auditState: "ready",
      deliveredKeys: new Set(),
      phaseInjectedChars: 0,
    };
  }
  return readTriggerAuditPhaseSnapshotFromDirectory(sessionDirectory, session);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function createOwnedLockfile(lockPath: string, token: string): Promise<boolean> {
  try {
    const handle = await open(
      lockPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      await handle.writeFile(
        `${JSON.stringify({ pid: process.pid, token, createdAt: new Date().toISOString() })}\n`,
        "utf8",
      );
    } finally {
      await handle.close();
    }
    return true;
  } catch (error) {
    if (hasErrorCode(error, "EEXIST")) return false;
    throw new SessionStorageError("session.io", "Could not acquire session trigger lock.", {
      cause: error,
    });
  }
}

async function releaseOwnedLockfile(lockPath: string, token: string): Promise<void> {
  try {
    const raw = await readFile(lockPath, "utf8");
    const parsed = JSON.parse(raw) as { readonly token?: unknown };
    if (parsed.token === token) {
      await unlink(lockPath);
    }
  } catch {
    // Lock already gone or replaced by a successor after stale reclaim; never delete another owner's lock.
  }
}

/**
 * Ownership-safe stale reclaim: only one contender holds `reclaimLock` at a time,
 * re-checks `lockPath` mtime while holding it, unlinks the stale file, and immediately
 * creates the replacement lockfile before releasing `reclaimLock`.
 */
async function tryReclaimAndAcquireStaleLock(
  sessionDirectory: string,
  lockPath: string,
  token: string,
  staleLockMs: number,
): Promise<boolean> {
  const reclaimPath = join(sessionDirectory, AUTO_TRIGGERS_RECLAIM_LOCK_FILENAME);
  let reclaimHandle: Awaited<ReturnType<typeof open>>;
  try {
    reclaimHandle = await open(
      reclaimPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    await reclaimHandle.close();
  } catch (error) {
    if (hasErrorCode(error, "EEXIST")) {
      const reclaimInfo = await stat(reclaimPath).catch(() => undefined);
      if (reclaimInfo !== undefined && Date.now() - reclaimInfo.mtimeMs > staleLockMs) {
        await unlink(reclaimPath).catch(() => {});
      }
      return false;
    }
    return false;
  }

  try {
    const info = await stat(lockPath).catch(() => undefined);
    if (info !== undefined && Date.now() - info.mtimeMs <= staleLockMs) {
      // Another contender already replaced the stale lock with a fresh one.
      return false;
    }
    if (info !== undefined) {
      await unlink(lockPath).catch(() => {});
    }
    return await createOwnedLockfile(lockPath, token);
  } finally {
    await unlink(reclaimPath).catch(() => {});
  }
}

/**
 * Bounded, ownership-safe per-session exclusive lockfile (`auto-triggers.lock`) used ONLY on
 * write paths (`recordAudit: true` and `appendTriggerResetIfExists`). Never called by `explain`.
 */
export async function withSessionTriggerLock<T>(
  sessionDirectory: string,
  fn: () => Promise<T>,
  options: SessionTriggerLockOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_LOCK_RETRY_DELAY_MS;
  const staleLockMs = options.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
  const lockPath = join(sessionDirectory, AUTO_TRIGGERS_LOCK_FILENAME);
  const token = randomUUID();
  const deadline = Date.now() + timeoutMs;

  while (true) {
    // eslint-disable-next-line no-await-in-loop -- bounded lock retry loop
    if (await createOwnedLockfile(lockPath, token)) {
      break;
    }

    if (Date.now() >= deadline) {
      throw new SessionStorageError("session.io", "Timed out waiting for session trigger lock.");
    }

    // eslint-disable-next-line no-await-in-loop -- stale check on lock contention
    const info = await stat(lockPath).catch(() => undefined);
    if (info !== undefined && Date.now() - info.mtimeMs > staleLockMs) {
      // eslint-disable-next-line no-await-in-loop -- atomic ownership-safe stale lock recovery
      if (await tryReclaimAndAcquireStaleLock(sessionDirectory, lockPath, token, staleLockMs)) {
        break;
      }
    }

    if (Date.now() >= deadline) {
      throw new SessionStorageError("session.io", "Timed out waiting for session trigger lock.");
    }
    // eslint-disable-next-line no-await-in-loop -- bounded retry sleep
    await sleep(retryDelayMs);
  }

  try {
    return await fn();
  } finally {
    await releaseOwnedLockfile(lockPath, token);
  }
}

/**
 * Append JSONL lines to a private session file (`0600`), checking the final byte of any
 * existing non-empty file and prepending `\n` if a prior write left a torn line without newline.
 * Ensures the entire payload is written before returning success.
 */
export async function appendPrivateTriggerJsonlLines(
  sessionDirectory: string,
  lines: readonly string[],
): Promise<void> {
  if (lines.length === 0) return;
  const targetPath = join(sessionDirectory, AUTO_TRIGGERS_FILENAME);

  const file = await open(
    targetPath,
    constants.O_CREAT |
      constants.O_RDWR |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0),
    0o600,
  );

  try {
    const details = await file.stat();
    if (
      !details.isFile() ||
      details.nlink > 1 ||
      (process.platform !== "win32" &&
        (details.uid !== process.getuid?.() || (details.mode & 0o077) !== 0))
    ) {
      throw new SessionStorageError(
        "session.state-invalid",
        `Refusing to append to unsafe trigger audit file ${targetPath}.`,
      );
    }

    let prefix = "";
    if (details.size > 0) {
      const tail = Buffer.allocUnsafe(1);
      const { bytesRead } = await file.read(tail, 0, 1, details.size - 1);
      if (bytesRead === 1 && tail[0] !== 0x0a) {
        prefix = "\n";
      }
    }

    const payload = Buffer.from(`${prefix}${lines.join("\n")}\n`, "utf8");
    let written = 0;
    while (written < payload.length) {
      // eslint-disable-next-line no-await-in-loop -- guarantee complete write before reporting success
      const result = await file.write(
        payload,
        written,
        payload.length - written,
        details.size + written,
      );
      if (result.bytesWritten <= 0) {
        throw new SessionStorageError(
          "session.io",
          `Incomplete write to trigger audit file ${targetPath}.`,
        );
      }
      written += result.bytesWritten;
    }
  } finally {
    await file.close();
  }
}

/**
 * Append a `type: "reset"` phase boundary to `auto-triggers.jsonl` ONLY if that file already
 * exists in the session directory. Never creates directories, audit files, or locks when absent.
 */
export async function appendTriggerResetIfExists(
  sessionsDirectory: string,
  session: SessionRef,
  reason: TriggerResetReason,
  options: SessionTriggerLockOptions = {},
): Promise<boolean> {
  const sessionDirectory = await existingPrivateSessionDirectory(sessionsDirectory, session);
  if (sessionDirectory === undefined) return false;

  const auditPath = join(sessionDirectory, AUTO_TRIGGERS_FILENAME);
  const existing = await lstat(auditPath).catch((error: unknown) => {
    if (hasErrorCode(error, "ENOENT")) return undefined;
    throw new SessionStorageError("session.io", "Could not inspect trigger audit file.", {
      cause: error,
    });
  });
  if (existing === undefined) return false;

  const record: TriggerResetRecord = {
    schemaVersion: 1,
    type: "reset",
    at: new Date().toISOString(),
    hostKey: session.hostKey,
    sessionId: session.sessionId,
    reason,
  };

  await withSessionTriggerLock(
    sessionDirectory,
    () => appendPrivateTriggerJsonlLines(sessionDirectory, [JSON.stringify(record)]),
    options,
  );
  return true;
}

/** Ensure private session directory exists before acquiring the session trigger write lock. */
export async function ensureTriggerSessionDirectory(
  sessionsDirectory: string,
  session: SessionRef,
): Promise<string> {
  return ensurePrivateSessionDirectory(sessionsDirectory, session);
}
