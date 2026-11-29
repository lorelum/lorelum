import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Reminder = { action?: "query" | "get"; question: string; closed: boolean };
export type Snapshot = [string, Reminder][];
export type DismissBinding = { sessionId: string; callId: string; id: string };

export const reminderId = /^P[1-9]\d*$/;
export const revisionId = /^[a-f0-9-]{36}$/;

export function isSnapshot(value: unknown): value is Snapshot {
  return (
    Array.isArray(value) &&
    value.every((row, i) => {
      if (!Array.isArray(row) || row.length !== 2 || row[0] !== `P${i + 1}`) return false;
      const item = row[1] as Partial<Reminder> | null;
      return (
        item !== null &&
        typeof item === "object" &&
        typeof item.question === "string" &&
        typeof item.closed === "boolean" &&
        (item.action === undefined || item.action === "query" || item.action === "get")
      );
    })
  );
}

export function reminderDirectory(): string {
  return join(homedir(), ".lorelum", "reminders");
}

function open(directory: string, create: boolean): Database {
  if (create) mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new Database(join(directory, "state.sqlite"), { create, strict: true });
  try {
    db.exec("PRAGMA busy_timeout = 1000");
    if (create) {
      db.exec(`CREATE TABLE IF NOT EXISTS reminder_revision (
        id TEXT PRIMARY KEY, snapshot TEXT NOT NULL,
        session_id TEXT, call_id TEXT, target TEXT
      )`);
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function readRevision(id: string, directory = reminderDirectory()): Snapshot | undefined {
  using db = open(directory, false);
  const row = db
    .query<{ snapshot: string }, [string]>("SELECT snapshot FROM reminder_revision WHERE id = ?")
    .get(id);
  return row ? (JSON.parse(row.snapshot) as Snapshot) : undefined;
}

export function createRevision(
  id: string,
  snapshot: Snapshot,
  binding?: DismissBinding,
  directory = reminderDirectory(),
): void {
  using db = open(directory, true);
  db.query(`INSERT INTO reminder_revision (id, snapshot, session_id, call_id, target)
    VALUES (?, ?, ?, ?, ?)`).run(
    id,
    JSON.stringify(snapshot),
    binding?.sessionId ?? null,
    binding?.callId ?? null,
    binding?.id ?? null,
  );
}

export function revokeDismiss(id: string, directory = reminderDirectory()): Snapshot | undefined {
  using db = open(directory, false);
  const row = db
    .query<{ snapshot: string }, [string]>(
      "UPDATE reminder_revision SET call_id = NULL WHERE id = ? RETURNING snapshot",
    )
    .get(id);
  return row ? (JSON.parse(row.snapshot) as Snapshot) : undefined;
}

export function dismissReminder(
  revision: string,
  binding: DismissBinding,
  directory = reminderDirectory(),
): "dismissed" | "inactive" {
  using db = open(directory, false);
  return db
    .transaction(() => {
      const row = db
        .query<{ snapshot: string }, [string, string, string, string]>(`
      SELECT snapshot FROM reminder_revision
      WHERE id = ? AND session_id = ? AND call_id = ? AND target = ?
    `)
        .get(revision, binding.sessionId, binding.callId, binding.id);
      if (!row) return "inactive";
      const snapshot = JSON.parse(row.snapshot) as Snapshot;
      const item = snapshot.find(([id]) => id === binding.id)?.[1];
      if (!item || item.closed) return "inactive";
      item.closed = true;
      db.query("UPDATE reminder_revision SET snapshot = ?, call_id = NULL WHERE id = ?").run(
        JSON.stringify(snapshot),
        revision,
      );
      return "dismissed";
    })
    .immediate();
}
