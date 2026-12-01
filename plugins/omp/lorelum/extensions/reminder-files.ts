import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

export interface Reminder {
  action?: "query" | "get";
  question: string;
  closed: boolean;
}

export type ReminderChange = { added: [string, Reminder][] } | { id: string; callId?: string };

export interface ReminderRecord {
  sessionId: string;
  key: string;
  dismissal?: true;
  binding?: { id: string; callId: string };
}

export function writeReminderFile(directory: string, name: string, change: ReminderChange): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(join(directory, name), JSON.stringify(change), { flag: "wx", mode: 0o600 });
}

export function readReminderRecord(
  directory: string,
  record: ReminderRecord,
): ReminderChange | undefined {
  // omp forks can inherit records in the originating session. Never interpret
  // a persisted session ID or record key as a path supplied by the caller.
  if (
    !record.sessionId ||
    /[\\/:\0]/.test(record.sessionId) ||
    record.sessionId === "." ||
    record.sessionId === ".." ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(record.key)
  )
    throw new Error("Invalid Lorelum reminder record reference.");
  const path = join(
    directory,
    "..",
    "..",
    record.sessionId,
    basename(directory),
    `${record.key}.json`,
  );
  try {
    return JSON.parse(readFileSync(path, "utf8")) as ReminderChange;
  } catch (error) {
    // A denied or interrupted dismissal never publishes a .json file.
    if (record.dismissal && (error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

export function removePendingDismissal(directory: string, key: string): void {
  rmSync(join(directory, `${key}.pending`), { force: true });
}
