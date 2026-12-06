import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { StoreBusyError } from "./errors";

export const LOCK_FILE_NAME = ".lock";
const DEFAULT_WAIT_MS = 5_000;
const DEFAULT_POLL_INTERVAL_MS = 25;
/** Grace period before an empty lock dir (creator between mkdir and owner publish) is considered stale. */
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

function isOwnerFileName(name: string): boolean {
  return name === "owner.json" || (name.startsWith("owner-") && name.endsWith(".json"));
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

type LockDirState =
  | { readonly kind: "absent" }
  | { readonly kind: "pending" }
  | { readonly kind: "empty-stale"; readonly staleTemps: readonly string[] }
  | { readonly kind: "owned"; readonly file: string; readonly record: MutationLockRecord }
  | { readonly kind: "legacy-file"; readonly record: MutationLockRecord | undefined };

async function readLockState(dir: string): Promise<LockDirState> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") return { kind: "absent" };
    if (code === "ENOTDIR") {
      try {
        return { kind: "legacy-file", record: parseLockRecord(await readFile(dir, "utf8"), dir) };
      } catch {
        return { kind: "legacy-file", record: undefined };
      }
    }
    throw error;
  }

  const ownerFile = entries.find(isOwnerFileName);
  if (ownerFile !== undefined) {
    try {
      const record = parseLockRecord(await readFile(join(dir, ownerFile), "utf8"), dir);
      return { kind: "owned", file: ownerFile, record };
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return { kind: "absent" };
      throw error;
    }
  }

  // No published owner file yet: either creator is between mkdir and rename, or crashed mid-setup.
  try {
    const info = await stat(dir);
    if (Date.now() - info.mtimeMs < EMPTY_LOCK_GRACE_MS) return { kind: "pending" };
    return {
      kind: "empty-stale",
      staleTemps: entries.filter(
        (name) => name.startsWith("owner.tmp-") || name.startsWith("dead-"),
      ),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return { kind: "absent" };
    return { kind: "pending" };
  }
}

/**
 * Reclaim a stale lock without any secondary guard directory:
 * - Renaming the exact `owner-<token>.json` file is atomic, so at most one waiter wins
 *   and a newly acquired lock (with a different token filename) is never touched.
 * - `rmdir(dir)` only removes an empty directory, so a live holder is never evicted.
 */
async function tryReclaimStale(dir: string, state: LockDirState): Promise<boolean> {
  if (state.kind === "owned") {
    if (isProcessAlive(state.record.pid)) return false;
    const deadFile = join(dir, `dead-${randomUUID()}`);
    try {
      await rename(join(dir, state.file), deadFile);
    } catch {
      return false;
    }
    await unlink(deadFile).catch(() => undefined);
    await rmdir(dir).catch(() => undefined);
    return true;
  }
  if (state.kind === "empty-stale") {
    for (const tmp of state.staleTemps) {
      // eslint-disable-next-line no-await-in-loop -- bounded cleanup of abandoned temp files
      await unlink(join(dir, tmp)).catch(() => undefined);
    }
    try {
      await rmdir(dir);
      return true;
    } catch {
      return false;
    }
  }
  if (state.kind === "legacy-file") {
    if (state.record !== undefined && isProcessAlive(state.record.pid)) return false;
    try {
      await unlink(dir);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export async function isMutationLockHeld(rootPath: string): Promise<boolean> {
  const dir = lockPath(rootPath);
  try {
    const state = await readLockState(dir);
    if (state.kind === "absent" || state.kind === "empty-stale") return false;
    if (state.kind === "pending") return true;
    if (state.kind === "legacy-file") {
      return state.record !== undefined && isProcessAlive(state.record.pid);
    }
    return isProcessAlive(state.record.pid);
  } catch {
    return true;
  }
}

export async function reclaimStaleMutationLock(rootPath: string): Promise<boolean> {
  const dir = lockPath(rootPath);
  const state = await readLockState(dir).catch(() => ({ kind: "pending" }) as const);
  return tryReclaimStale(dir, state);
}

/**
 * Cross-process per-directory mutation lock using atomic `mkdir` + token-named owner file.
 * Stale locks from dead processes are reclaimed atomically via `unlink(owner-<token>)` + `rmdir`,
 * leaving no secondary lock directories behind if a reclaimer crashes.
 */
export async function acquireMutationLock(
  rootPath: string,
  options: AcquireLockOptions = {},
): Promise<MutationLockHandle> {
  const dir = lockPath(rootPath);
  const waitMs = options.waitMs ?? DEFAULT_WAIT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const deadline = Date.now() + waitMs;
  const ownerToken = randomUUID();
  const record: MutationLockRecord = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    ownerToken,
  };
  const ownerFile = join(dir, `owner-${ownerToken}.json`);

  for (;;) {
    let created = false;
    try {
      // eslint-disable-next-line no-await-in-loop -- serial lock acquisition poll
      await mkdir(dir);
      created = true;
      const tmp = join(dir, `owner.tmp-${ownerToken}`);
      // eslint-disable-next-line no-await-in-loop -- publish owner atomically before returning handle
      await writeFile(tmp, JSON.stringify(record), "utf8");
      // eslint-disable-next-line no-await-in-loop
      await rename(tmp, ownerFile);
      let released = false;
      return {
        async release() {
          if (released) return;
          released = true;
          await unlink(ownerFile).catch(() => undefined);
          await rmdir(dir).catch(() => undefined);
        },
      };
    } catch (error) {
      if (created) {
        // eslint-disable-next-line no-await-in-loop -- terminal cleanup before throwing
        await Promise.all([
          unlink(join(dir, `owner.tmp-${ownerToken}`)).catch(() => undefined),
          unlink(ownerFile).catch(() => undefined),
        ]);
        // eslint-disable-next-line no-await-in-loop -- terminal cleanup before throwing
        await rmdir(dir).catch(() => undefined);
        throw new StoreBusyError(`cannot publish mutation lock owner at ${dir}`, error);
      }
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "EEXIST") {
        throw new StoreBusyError(`cannot acquire mutation lock at ${dir}`, error);
      }
    }

    // eslint-disable-next-line no-await-in-loop
    const existing = await readLockState(dir).catch(() => ({ kind: "pending" }) as const);
    if (existing.kind === "absent") continue;
    if (
      existing.kind === "empty-stale" ||
      existing.kind === "legacy-file" ||
      (existing.kind === "owned" && !isProcessAlive(existing.record.pid))
    ) {
      // eslint-disable-next-line no-await-in-loop
      if (await tryReclaimStale(dir, existing)) continue;
    }
    if (Date.now() >= deadline) {
      const detail =
        existing.kind === "owned"
          ? `pid ${existing.record.pid} (started ${existing.record.startedAt})`
          : "another writer";
      throw new StoreBusyError(`mutation lock is held by ${detail}`);
    }
    // eslint-disable-next-line no-await-in-loop
    await Bun.sleep(pollIntervalMs);
  }
}
