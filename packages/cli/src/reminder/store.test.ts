import { expect, test } from "bun:test";
import { createSessionService } from "@lorelum/backend/client";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dismissReminder, ompReminderDirectory } from "./store.js";

test("a dismissal consumes only the prepared record in the selected session", async () => {
  const root = mkdtempSync(join(tmpdir(), "lorelum-reminders-"));
  const sessions = createSessionService({ sessionsDirectory: join(root, "sessions") });
  const binding = { callId: "call-a", id: "P1" };
  const token = crypto.randomUUID();
  const sibling = crypto.randomUUID();
  try {
    const a = { hostKey: "omp", sessionId: "a" } as const;
    const b = { hostKey: "omp", sessionId: "b" } as const;
    const directory = await ompReminderDirectory(a, "write", sessions);
    const other = await ompReminderDirectory(b, "write", sessions);
    expect(directory).toBe(join(root, "sessions", "omp", "a", "reminders"));
    rmSync(sessions.sessionDirectory(b), { recursive: true });
    expect(await ompReminderDirectory(b, "read", sessions)).toBe(other);
    expect(existsSync(sessions.sessionDirectory(b))).toBe(false);
    mkdirSync(directory);
    writeFileSync(join(directory, `${token}.pending`), JSON.stringify(binding));
    writeFileSync(join(directory, `${sibling}.pending`), JSON.stringify(binding));
    expect(dismissReminder(other, token, binding)).toBe("inactive");
    expect(dismissReminder(directory, token, { ...binding, callId: "call-b" })).toBe("inactive");
    expect(dismissReminder(directory, token, { ...binding, id: "P2" })).toBe("inactive");
    expect(dismissReminder(directory, token, binding)).toBe("dismissed");
    expect(dismissReminder(directory, token, binding)).toBe("inactive");
    expect(JSON.parse(readFileSync(join(directory, `${token}.json`), "utf8"))).toEqual(binding);
    expect(dismissReminder(directory, sibling, binding)).toBe("dismissed");
    const transient = { ...binding, sessionId: "a" };
    writeFileSync(join(directory, `${token}.pending`), JSON.stringify(transient));
    expect(dismissReminder(directory, token, { ...transient, sessionId: "b" })).toBe("inactive");
    expect(dismissReminder(directory, token, transient)).toBe("dismissed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
