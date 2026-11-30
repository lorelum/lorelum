import { expect, test } from "bun:test";
import { createSessionService } from "@lorelum/backend/client";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
    const directory = await ompReminderDirectory({ hostKey: "omp", sessionId: "a" }, sessions);
    const other = await ompReminderDirectory({ hostKey: "omp", sessionId: "b" }, sessions);
    expect(directory).toBe(join(root, "sessions", "omp", "a", "reminders"));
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
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
