import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { StoreBusyError } from "./errors";

export const LOCK_FILE_NAME = ".lock";
const OWNER_FILE_NAME = "owner.json";
const DEFAULT_WAIT_MS = 5_000;
const DEFAULT_POLL_INTERVAL_MS = 25;
/** Grace period before an empty lock dir (creator between mkdir and rename) is considered stale. */
const EMPTY_LOCK_GRACE_MS = 250;

export interface MutationLockRecord {
  readonly pid: number;
  readonly startedAt: string;
  readonly ownerToken?: string;
}

export interface MutationLockHandle {
  release(): Promise<void>;
}

export interface AcquireLockOptions {
  waitMs?: number;
  pollIntervalMs?: number;
}

export function lockPath(rootPath: string): string {
  return join(rootPath, LOCK_FILE_NAME);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return typeof error === "object" && error !== null && "code" in error && error.code === "EPERM";
  }
}

export function parseLockRecord(text: string, path: string): MutationLockRecord {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new StoreBusyError(`lock file ${path} is not valid JSON`, error);
  }
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    typeof (value as Record<string, unknown>).pid !== "number" ||
    !Number.isSafeInteger((value as Record<string, unknown>).pid) ||
    ((value as Record<string, unknown>).pid as number) <= 0 ||
    typeof (value as Record<string, unknown>).startedAt !== "string"
  ) {
    throw new StoreBusyError(`lock file ${path} has an unsupported shape`);
  }
  const rec = value as Record<string, unknown>;
  return {
    pid: rec.pid as number,
    startedAt: rec.startedAt as string,
    ...(typeof rec.ownerToken === "string" && rec.ownerToken.length > 0
      ? { ownerToken: rec.ownerToken }
      : {}),
  };
}

async function readOwnerRecord(
  dir: string,
): Promise<MutationLockRecord | "absent" | "empty-stale" | "pending"> {
  try {
    const text = await readFile(join(dir, OWNER_FILE_NAME), "utf8");
    return parseLockRecord(text, dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") {
      // Distinguish a released lock ("absent") from a creator between mkdir and owner.json rename.
      try {
        const info = await stat(dir);
        if (!info.isDirectory()) return "empty-stale";
        return Date.now() - info.mtimeMs < EMPTY_LOCK_GRACE_MS ? "pending" : "empty-stale";
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException | null)?.code === "ENOENT") return "absent";
        return "pending";
      }
    }
    if (code === "ENOTDIR") {
      // Legacy flat lock file: parse directly so stale file locks can still be reclaimed.
      try {
        return parseLockRecord(await readFile(dir, "utf8"), dir);
      } catch {
        return "empty-stale";
      }
    }
    throw error;
  }
}

/**
 * Serialize stale-lock reclamation with a sibling `.reclaim` dir and re-verify
 * inside it so two waiters or a fresh live acquirer can never have a live lock evicted.
 */
async function tryReclaimStale(dir: string, expectedDeadToken?: string): Promise<boolean> {
  const reclaimGuard = `${dir}.reclaim`;
  try {
    await mkdir(reclaimGuard);
  } catch {
    return false;
  }
  try {
    const current = await readOwnerRecord(dir).catch(() => "pending" as const);
    if (current === "absent" || current === "pending") return false;
    if (current !== "empty-stale") {
      if (isProcessAlive(current.pid)) return false;
      if (expectedDeadToken !== undefined && current.ownerToken !== expectedDeadToken) {
        return false;
      }
    }
    const quarantine = `${dir}.stale-${randomUUID()}`;
    try {
      await rename(dir, quarantine);
    } catch {
      return false;
    }
    await rm(quarantine, { recursive: true, force: true }).catch(() => undefined);
    return true;
  } finally {
    await rm(reclaimGuard, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function isMutationLockHeld(rootPath: string): Promise<boolean> {
  const dir = lockPath(rootPath);
  try {
    const record = await readOwnerRecord(dir);
    if (record === "absent" || record === "empty-stale") return false;
    if (record === "pending") return true;
    return isProcessAlive(record.pid);
  } catch {
    return true;
  }
}

export async function reclaimStaleMutationLock(rootPath: string): Promise<boolean> {
  const dir = lockPath(rootPath);
  const record = await readOwnerRecord(dir).catch(() => "pending" as const);
  if (record === "absent" || record === "pending") return false;
  if (record !== "empty-stale" && isProcessAlive(record.pid)) return false;
  return tryReclaimStale(dir, record === "empty-stale" ? undefined : record.ownerToken);
}

/**
 * Cross-process per-directory mutation lock using atomic mkdir + renamed owner.json.
 * Stale locks from dead processes are reclaimed atomically via guarded rename.
 */
export async function acquireMutationLock(
  rootPath: string,
  options: AcquireLockOptions = {},
): Promise<MutationLockHandle> {
  const dir = lockPath(rootPath);
  const waitMs = options.waitMs ?? DEFAULT_WAIT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const deadline = Date.now() + waitMs;
  const record: MutationLockRecord = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    ownerToken: randomUUID(),
  };

  for (;;) {
    try {
      // eslint-disable-next-line no-await-in-loop -- serial lock acquisition poll
      await mkdir(dir);
      const tmp = join(dir, `owner.tmp-${record.ownerToken}`);
      // eslint-disable-next-line no-await-in-loop -- publish owner atomically before returning handle
      await writeFile(tmp, JSON.stringify(record), "utf8");
      // eslint-disable-next-line no-await-in-loop
      await rename(tmp, join(dir, OWNER_FILE_NAME));
      let released = false;
      return {
        async release() {
          if (released) return;
          released = true;
          const current = await readOwnerRecord(dir).catch(() => "absent" as const);
          if (
            current !== "absent" &&
            current !== "empty-stale" &&
            current !== "pending" &&
            current.ownerToken === record.ownerToken
          ) {
            await rm(dir, { recursive: true, force: true }).catch(() => undefined);
          }
        },
      };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "EEXIST") {
        throw new StoreBusyError(`cannot acquire mutation lock at ${dir}`, error);
      }
    }

    // eslint-disable-next-line no-await-in-loop
    const existing = await readOwnerRecord(dir).catch(() => "pending" as const);
    if (existing === "absent") {
      // Previous holder just released: retry mkdir directly without touching the path.
      continue;
    }
    if (existing === "empty-stale") {
      // eslint-disable-next-line no-await-in-loop
      if (await tryReclaimStale(dir)) continue;
    } else if (existing !== "pending" && !isProcessAlive(existing.pid)) {
      // eslint-disable-next-line no-await-in-loop
      if (await tryReclaimStale(dir, existing.ownerToken)) continue;
    }
    if (Date.now() >= deadline) {
      const detail =
        existing !== "pending" && existing !== "empty-stale"
          ? `pid ${existing.pid} (started ${existing.startedAt})`
          : "another writer";
      throw new StoreBusyError(`mutation lock is held by ${detail}`);
    }
    // eslint-disable-next-line no-await-in-loop
    await Bun.sleep(pollIntervalMs);
  }
}
