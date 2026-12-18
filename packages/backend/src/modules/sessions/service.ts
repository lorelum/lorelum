import { resolve } from "node:path";

import {
  SessionStorageError,
  defaultSessionsDirectory as engineDefaultSessionsDirectory,
  ensurePrivateSessionDirectory,
  existingPrivateSessionDirectory,
  resolveSessionDirectory,
} from "@lorelum/engine";

import { BackendError } from "../../protocol/errors";
import { sessionRefSchema, type SessionRef } from "./model";

export interface SessionService {
  readonly sessionsDirectory: string;
  resolve(explicit?: SessionRef): SessionRef | undefined;
  sessionDirectory(session: SessionRef): string;
}

export interface CreateSessionServiceOptions {
  readonly sessionsDirectory?: string;
}

export function defaultSessionsDirectory(homeDirectory?: string): string {
  return engineDefaultSessionsDirectory(homeDirectory);
}

function mapSessionError(error: unknown): never {
  if (error instanceof BackendError) throw error;
  if (error instanceof SessionStorageError) {
    if (error.code === "session.invalid") {
      throw new BackendError("backend.invalid-request", { cause: error });
    }
    if (error.code === "session.state-invalid") {
      throw new BackendError("backend.state-invalid", { cause: error });
    }
    throw new BackendError("backend.failed", { cause: error });
  }
  throw error;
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
      try {
        return resolveSessionDirectory(sessionsDirectory, parsed.data);
      } catch (error) {
        mapSessionError(error);
      }
    },
  };
}

/** Check/create the private directory chain before a session file is accessed. */
export async function ensureSessionDirectory(
  sessions: SessionService,
  session: SessionRef,
): Promise<string> {
  sessions.sessionDirectory(session);
  try {
    return await ensurePrivateSessionDirectory(sessions.sessionsDirectory, session);
  } catch (error) {
    mapSessionError(error);
  }
}

/** Return undefined when the session directory has not been created yet. */
export async function existingSessionDirectory(
  sessions: SessionService,
  session: SessionRef,
): Promise<string | undefined> {
  sessions.sessionDirectory(session);
  try {
    return await existingPrivateSessionDirectory(sessions.sessionsDirectory, session);
  } catch (error) {
    mapSessionError(error);
  }
}
