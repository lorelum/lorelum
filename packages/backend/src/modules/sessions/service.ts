import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { resolveLorelumPaths } from "@lorelum/config";

import { BackendError } from "../../protocol/errors";
import { checkDirectory } from "../../runtime/runtime-state";
import { sessionRefSchema, type SessionRef } from "./model";

export interface SessionService {
  readonly sessionsDirectory: string;
  resolve(explicit?: SessionRef): SessionRef | undefined;
  sessionDirectory(session: SessionRef): string;
}

export interface CreateSessionServiceOptions {
  readonly sessionsDirectory?: string;
}

export function defaultSessionsDirectory(homeDirectory = homedir()): string {
  return join(resolveLorelumPaths(homeDirectory).rootDirectory, "sessions");
}

function isWithin(parent: string, child: string): boolean {
  const difference = relative(parent, child);
  return difference !== ".." && !difference.startsWith(`..${sep}`) && !isAbsolute(difference);
}

/** Shared user-level session directory resolver and session identity validator. */
export function createSessionService(options: CreateSessionServiceOptions = {}): SessionService {
  const sessionsDirectory = resolve(options.sessionsDirectory ?? defaultSessionsDirectory());

  return {
    sessionsDirectory,

    resolve(explicit) {
      if (explicit === undefined) return undefined;
      const parsed = sessionRefSchema.safeParse(explicit);
      return parsed.success ? parsed.data : undefined;
    },

    sessionDirectory(session) {
      const parsed = sessionRefSchema.safeParse(session);
      if (!parsed.success) throw new BackendError("backend.invalid-request");
      const directory = resolve(sessionsDirectory, parsed.data.hostKey, parsed.data.sessionId);
      if (!isWithin(sessionsDirectory, directory) || directory === sessionsDirectory) {
        throw new BackendError("backend.invalid-request");
      }
      return directory;
    },
  };
}

/** Check/create the private directory chain before a session file is accessed. */
export async function ensureSessionDirectory(
  sessions: SessionService,
  session: SessionRef,
): Promise<string> {
  const directory = sessions.sessionDirectory(session);
  const hostDirectory = resolve(directory, "..");
  const [dirOk, hostOk, rootOk] = await Promise.all([
    checkDirectory(directory),
    checkDirectory(hostDirectory),
    checkDirectory(sessions.sessionsDirectory),
  ]);
  if (dirOk && hostOk && rootOk) {
    return directory;
  }
  await checkDirectory(sessions.sessionsDirectory, true);
  await checkDirectory(hostDirectory, true);
  await checkDirectory(directory, true);
  return directory;
}

/** Return undefined when the session directory has not been created yet. */
export async function existingSessionDirectory(
  sessions: SessionService,
  session: SessionRef,
): Promise<string | undefined> {
  const directory = sessions.sessionDirectory(session);
  const hostDirectory = resolve(directory, "..");
  const [dirOk, hostOk, rootOk] = await Promise.all([
    checkDirectory(directory),
    checkDirectory(hostDirectory),
    checkDirectory(sessions.sessionsDirectory),
  ]);
  return dirOk && hostOk && rootOk ? directory : undefined;
}
