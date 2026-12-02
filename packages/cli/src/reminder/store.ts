import {
  createSessionService,
  ensureSessionDirectory,
  existingSessionDirectory,
  type SessionRef,
} from "@lorelum/backend/client";
import { readFileSync, renameSync } from "node:fs";
import { join } from "node:path";

export const reminderId = /^P[1-9]\d*$/;
export const reminderRecordId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export async function ompReminderDirectory(
  session: SessionRef,
  access: "read" | "write",
  sessions = createSessionService(),
): Promise<string> {
  const owner =
    access === "write"
      ? await ensureSessionDirectory(sessions, session)
      : ((await existingSessionDirectory(sessions, session)) ?? sessions.sessionDirectory(session));
  return join(owner, "reminders");
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

/** Commit a single prepared dismissal. Rename wins once, or loses to host cleanup. */
export function dismissReminder(
  directory: string,
  record: string,
  binding: { callId: string; id: string; sessionId?: string },
): "dismissed" | "inactive" {
  const pending = join(directory, `${record}.pending`);
  try {
    const entry = JSON.parse(readFileSync(pending, "utf8"));
    if (
      entry.callId !== binding.callId ||
      entry.id !== binding.id ||
      entry.sessionId !== binding.sessionId
    )
      return "inactive";
    renameSync(pending, join(directory, `${record}.json`));
    return "dismissed";
  } catch (error) {
    if (missing(error)) return "inactive";
    throw error;
  }
}
