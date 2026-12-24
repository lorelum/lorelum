import { expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SESSION_HOST_KEYS } from "@lorelum/config";
import { hostKeySchema, sessionRefSchema, type SessionRef } from "./model";
import { createSessionService } from "./service";

async function temporaryDirectory(): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), "lorelum-sessions-")));
}

test("accepts exactly the seven supported session host keys across config and backend", () => {
  const expected = ["agy", "codex", "cursor", "dsh", "workbuddy", "zcode", "omp"] as const;
  expect([...SESSION_HOST_KEYS]).toEqual([...expected]);
  expect([...hostKeySchema.options]).toEqual([...expected]);
  expect(hostKeySchema.safeParse("removed-host").success).toBe(false);
});

test("resolves only valid explicit session identities", async () => {
  const directory = await temporaryDirectory();
  try {
    const sessions = createSessionService({ sessionsDirectory: join(directory, "sessions") });
    const explicit = { hostKey: "codex", sessionId: "explicit-session" } as const;

    expect(sessions.resolve(explicit)).toEqual(explicit);
    expect(sessions.resolve(undefined)).toBeUndefined();
    expect(
      sessions.resolve({ hostKey: "codex", sessionId: "../outside" } as unknown as SessionRef),
    ).toBeUndefined();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("uses the original safe session ID as one directory component", async () => {
  const directory = await temporaryDirectory();
  try {
    const sessionsDirectory = join(directory, "sessions");
    const sessions = createSessionService({ sessionsDirectory });
    const session = { hostKey: "codex", sessionId: "codex-session-raw-id" } as const;

    expect(sessions.sessionDirectory(session)).toBe(
      join(sessionsDirectory, "codex", "codex-session-raw-id"),
    );
    for (const sessionId of ["../outside", "nested/session", "nested\\session", ".", ".."]) {
      expect(sessionRefSchema.safeParse({ hostKey: "codex", sessionId }).success).toBe(false);
    }
    expect(() =>
      sessions.sessionDirectory({
        hostKey: "codex",
        sessionId: "../outside",
      } as unknown as SessionRef),
    ).toThrow();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
