import { lstat, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { resolveLorelumPaths } from "../paths/lorelum";

export const SESSION_HOST_KEYS = [
  "agy",
  "claude",
  "codex",
  "cursor",
  "dsh",
  "workbuddy",
  "zcode",
  "omp",
] as const;

export type SessionHostKey = (typeof SESSION_HOST_KEYS)[number];

export interface SessionRef {
  readonly hostKey: SessionHostKey;
  readonly sessionId: string;
}

export type SessionStorageErrorCode = "session.invalid" | "session.state-invalid" | "session.io";

export class SessionStorageError extends Error {
  readonly code: SessionStorageErrorCode;

  constructor(code: SessionStorageErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SessionStorageError";
    this.code = code;
  }
}

const HOST_KEY_SET: ReadonlySet<string> = new Set(SESSION_HOST_KEYS);

// Reject lone UTF-16 surrogates without allocating a round-trip Buffer.
const LONE_SURROGATE_PATTERN =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export function isSessionHostKey(value: unknown): value is SessionHostKey {
  return typeof value === "string" && HOST_KEY_SET.has(value);
}

/** Matches valid UTF-8, <= 120 bytes, single safe path component. */
export function isValidSessionId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    Buffer.byteLength(value, "utf8") <= 120 &&
    !LONE_SURROGATE_PATTERN.test(value) &&
    value !== "." &&
    value !== ".." &&
    !/[\\/]/.test(value) &&
    !value.includes("\0")
  );
}

export function isValidSessionRef(value: unknown): value is SessionRef {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return isSessionHostKey(record.hostKey) && isValidSessionId(record.sessionId);
}

export function defaultSessionsDirectory(homeDirectory = homedir()): string {
  return join(resolveLorelumPaths(homeDirectory).rootDirectory, "sessions");
}

function isWithin(parent: string, child: string): boolean {
  const difference = relative(parent, child);
  return difference !== ".." && !difference.startsWith(`..${sep}`) && !isAbsolute(difference);
}

export function hasErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === code
  );
}

/** Resolve and validate that `<sessionsDir>/<hostKey>/<sessionId>` stays inside `sessionsDir`. */
export function resolveSessionDirectory(sessionsDirectory: string, session: SessionRef): string {
  if (!isValidSessionRef(session)) {
    throw new SessionStorageError("session.invalid", "Invalid session identity.");
  }
  const root = resolve(sessionsDirectory);
  const directory = resolve(root, session.hostKey, session.sessionId);
  if (!isWithin(root, directory) || directory === root) {
    throw new SessionStorageError("session.invalid", "Session path escapes sessions directory.");
  }
  return directory;
}

/** Verify a private runtime directory (non-symlink, directory, owned by current uid, 0700). */
export async function checkPrivateSessionDirectory(
  directory: string,
  create = false,
): Promise<boolean> {
  const absolute = resolve(directory);
  try {
    if (create) await mkdir(absolute, { recursive: true, mode: 0o700 });
  } catch (error) {
    if (!hasErrorCode(error, "EEXIST")) {
      throw new SessionStorageError("session.io", `Could not create directory ${absolute}.`, {
        cause: error,
      });
    }
  }
  try {
    const info = await lstat(absolute);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new SessionStorageError(
        "session.state-invalid",
        `Session directory ${absolute} is ${info.isSymbolicLink() ? "a symlink" : "not a directory"}.`,
      );
    }
    if (process.platform !== "win32") {
      const uid = process.getuid?.();
      if (info.uid !== uid) {
        throw new SessionStorageError(
          "session.state-invalid",
          `Session directory ${absolute} is owned by uid ${info.uid} (expected ${uid}).`,
        );
      }
      if ((info.mode & 0o077) !== 0) {
        throw new SessionStorageError(
          "session.state-invalid",
          `Session directory ${absolute} has group/other permissions 0${(info.mode & 0o777).toString(8)}.`,
        );
      }
    }
    return true;
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) return false;
    if (error instanceof SessionStorageError) throw error;
    throw new SessionStorageError("session.io", `Could not inspect directory ${absolute}.`, {
      cause: error,
    });
  }
}

/** Return the validated existing session directory or `undefined` when absent. */
export async function existingPrivateSessionDirectory(
  sessionsDirectory: string,
  session: SessionRef,
): Promise<string | undefined> {
  const root = resolve(sessionsDirectory);
  const directory = resolveSessionDirectory(root, session);
  const hostDirectory = resolve(directory, "..");
  const [dirOk, hostOk, rootOk] = await Promise.all([
    checkPrivateSessionDirectory(directory),
    checkPrivateSessionDirectory(hostDirectory),
    checkPrivateSessionDirectory(root),
  ]);
  return dirOk && hostOk && rootOk ? directory : undefined;
}

/** Ensure the private session directory chain exists (`0700`) and return its path. */
export async function ensurePrivateSessionDirectory(
  sessionsDirectory: string,
  session: SessionRef,
): Promise<string> {
  const root = resolve(sessionsDirectory);
  const directory = resolveSessionDirectory(root, session);
  const hostDirectory = resolve(directory, "..");
  const [dirOk, hostOk, rootOk] = await Promise.all([
    checkPrivateSessionDirectory(directory),
    checkPrivateSessionDirectory(hostDirectory),
    checkPrivateSessionDirectory(root),
  ]);
  if (dirOk && hostOk && rootOk) return directory;
  await checkPrivateSessionDirectory(root, true);
  await checkPrivateSessionDirectory(hostDirectory, true);
  await checkPrivateSessionDirectory(directory, true);
  return directory;
}
