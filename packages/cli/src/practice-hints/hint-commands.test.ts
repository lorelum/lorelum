import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ReadHint, SessionRef } from "@lorelum/backend/client";
import { AUTO_TRIGGERS_FILENAME, AUTO_TRIGGERS_LOCK_FILENAME } from "@lorelum/engine";

import { run } from "../main.js";
import { createHintCommands } from "./hint-commands.js";

class MemoryWriter {
  value = "";

  write(message: string): void {
    this.value += message;
  }
}

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function makeSessionsDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "lore-hint-cmd-"));
  temporaryDirectories.push(root);
  const sessionsDir = join(root, "sessions");
  await mkdir(sessionsDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") await chmod(sessionsDir, 0o700);
  return sessionsDir;
}

async function appendRead(
  sessionsDir: string,
  session: SessionRef,
  hint: ReadHint,
): Promise<string> {
  const hostDir = join(sessionsDir, session.hostKey);
  const sessionDir = join(hostDir, session.sessionId);
  await mkdir(sessionDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    await chmod(hostDir, 0o700);
    await chmod(sessionDir, 0o700);
  }
  const readsPath = join(sessionDir, "practice-reads.jsonl");
  const record = JSON.stringify({
    hostKey: session.hostKey,
    sessionId: session.sessionId,
    cwd: "/workspace/demo",
    readAt: "2026-04-01T12:00:00.000Z",
    hint,
  });
  let existing = "";
  try {
    existing = await readFile(readsPath, "utf8");
  } catch {
    // New file.
  }
  await writeFile(readsPath, `${existing}${record}\n`, { mode: 0o600 });
  if (process.platform !== "win32") await chmod(readsPath, 0o600);
  return readsPath;
}

function makeHint(suffix: string, appliesWhen = `When handling ${suffix}`): ReadHint {
  return {
    id: `pack.topic.${suffix}`,
    digest: `sha256:${suffix}`,
    title: `Title ${suffix}`,
    appliesWhen,
  };
}

async function invoke(
  argv: string[],
  options: {
    readonly sessionsDirectory: string;
    readonly environment?: Readonly<Record<string, string | undefined>>;
  },
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  const stdout = new MemoryWriter();
  const stderr = new MemoryWriter();
  const registry = createHintCommands({
    sessionsDirectory: options.sessionsDirectory,
    environment: () => options.environment ?? {},
  });
  const exitCode = await run(argv, { registry, stdout, stderr });
  return { exitCode, stdout: stdout.value, stderr: stderr.value };
}

describe("lore hint commands", () => {
  test("rejects missing or half-specified session scope without guessing or creating directories", async () => {
    const sessionsDirectory = await makeSessionsDir();

    const missing = await invoke(["hint", "list", "--json"], { sessionsDirectory });
    expect(missing.exitCode).toBe(2);
    expect(JSON.parse(missing.stdout)).toMatchObject({
      ok: false,
      command: "hint.list",
      error: { code: "hint.session-required" },
    });

    const hostOnly = await invoke(["hint", "clear", "--host", "agy", "--json"], {
      sessionsDirectory,
      environment: { LORELUM_HOST_KEY: "codex", LORELUM_HOST_SESSION_ID: "env-session" },
    });
    expect(hostOnly.exitCode).toBe(2);
    expect(JSON.parse(hostOnly.stdout)).toMatchObject({
      ok: false,
      command: "hint.clear",
      error: { code: "hint.session-required" },
    });

    const sessionOnly = await invoke(["hint", "clear", "--session", "s1", "--json"], {
      sessionsDirectory,
    });
    expect(sessionOnly.exitCode).toBe(2);
    expect(JSON.parse(sessionOnly.stdout)).toMatchObject({
      ok: false,
      command: "hint.clear",
      error: { code: "hint.session-required" },
    });

    const invalidHost = await invoke(
      ["hint", "list", "--host", "unknown-host", "--session", "s1", "--json"],
      { sessionsDirectory },
    );
    expect(invalidHost.exitCode).toBe(2);
    expect(JSON.parse(invalidHost.stdout)).toMatchObject({
      ok: false,
      error: { code: "usage.invalid" },
    });

    const traversalSession = await invoke(
      ["hint", "list", "--host", "agy", "--session", "../escape", "--json"],
      { sessionsDirectory },
    );
    expect(traversalSession.exitCode).toBe(2);
    expect(JSON.parse(traversalSession.stdout)).toMatchObject({
      ok: false,
      error: { code: "usage.invalid" },
    });
  });

  test("handles empty sessions cleanly without creating extra session directories", async () => {
    const sessionsDirectory = await makeSessionsDir();
    const env = { LORELUM_HOST_KEY: "agy", LORELUM_HOST_SESSION_ID: "empty-session" };

    const listText = await invoke(["hint", "list"], { sessionsDirectory, environment: env });
    expect(listText.exitCode).toBe(0);
    expect(listText.stdout).toContain("Session: agy/empty-session");
    expect(listText.stdout).toContain("No active read-Practice hints.");

    const clearRes = await invoke(["hint", "clear", "--json"], {
      sessionsDirectory,
      environment: env,
    });
    expect(clearRes.exitCode).toBe(0);
    expect(JSON.parse(clearRes.stdout)).toMatchObject({
      ok: true,
      command: "hint.clear",
      data: { hostKey: "agy", sessionId: "empty-session", state: "cleared", clearedCount: 0 },
    });

    const dropRes = await invoke(["hint", "drop", "pack.topic.a", "--json"], {
      sessionsDirectory,
      environment: env,
    });
    expect(dropRes.exitCode).toBe(0);
    expect(JSON.parse(dropRes.stdout)).toMatchObject({
      ok: true,
      data: { id: "pack.topic.a", state: "dropped", changed: false, unpinned: false },
    });

    const unpinRes = await invoke(["hint", "unpin", "pack.topic.a", "--json"], {
      sessionsDirectory,
      environment: env,
    });
    expect(unpinRes.exitCode).toBe(0);
    expect(JSON.parse(unpinRes.stdout)).toMatchObject({
      ok: true,
      data: { id: "pack.topic.a", state: "unpinned", changed: false, pinnedCount: 0 },
    });

    const pinRes = await invoke(["hint", "pin", "pack.topic.a", "--json"], {
      sessionsDirectory,
      environment: env,
    });
    expect(pinRes.exitCode).toBe(2);
    expect(JSON.parse(pinRes.stdout)).toMatchObject({
      ok: false,
      error: { code: "hint.not-found" },
    });

    await expect(stat(join(sessionsDirectory, "agy", "empty-session"))).rejects.toThrow();
  });

  test("supports list, pin, unpin, drop, and clear end-to-end while keeping practice-reads.jsonl immutable", async () => {
    const sessionsDirectory = await makeSessionsDir();
    const session: SessionRef = { hostKey: "agy", sessionId: "main-session" };
    const env = { LORELUM_HOST_KEY: "agy", LORELUM_HOST_SESSION_ID: "main-session" };

    const readsPath = await appendRead(sessionsDirectory, session, makeHint("one"));
    await appendRead(sessionsDirectory, session, makeHint("two"));
    await appendRead(sessionsDirectory, session, makeHint("three"));
    await appendRead(sessionsDirectory, session, makeHint("four"));
    const originalReads = await readFile(readsPath, "utf8");

    // Pin first three Practices
    const pinOne = await invoke(["hint", "pin", "pack.topic.one", "--json"], {
      sessionsDirectory,
      environment: env,
    });
    expect(pinOne.exitCode).toBe(0);
    expect(JSON.parse(pinOne.stdout)).toMatchObject({
      ok: true,
      command: "hint.pin",
      data: {
        id: "pack.topic.one",
        state: "pinned",
        changed: true,
        pinnedCount: 1,
        maxPinned: 3,
      },
    });

    // Idempotent re-pin
    const pinOneAgain = await invoke(["hint", "pin", "pack.topic.one", "--json"], {
      sessionsDirectory,
      environment: env,
    });
    expect(pinOneAgain.exitCode).toBe(0);
    expect(JSON.parse(pinOneAgain.stdout)).toMatchObject({
      ok: true,
      data: { id: "pack.topic.one", changed: false, pinnedCount: 1 },
    });

    await invoke(["hint", "pin", "pack.topic.two", "--json"], {
      sessionsDirectory,
      environment: env,
    });
    await invoke(["hint", "pin", "pack.topic.three", "--json"], {
      sessionsDirectory,
      environment: env,
    });

    // 4th pin hits limit
    const pinFour = await invoke(["hint", "pin", "pack.topic.four", "--json"], {
      sessionsDirectory,
      environment: env,
    });
    expect(pinFour.exitCode).toBe(2);
    expect(JSON.parse(pinFour.stdout)).toMatchObject({
      ok: false,
      error: { code: "hint.pin-limit" },
    });

    // Invalid Practice ID format rejected with usage.invalid
    const invalidId = await invoke(["hint", "pin", "Not Valid ID!", "--json"], {
      sessionsDirectory,
      environment: env,
    });
    expect(invalidId.exitCode).toBe(2);
    expect(JSON.parse(invalidId.stdout)).toMatchObject({
      ok: false,
      error: { code: "usage.invalid" },
    });

    // Unpin two
    const unpinTwo = await invoke(["hint", "unpin", "pack.topic.two", "--json"], {
      sessionsDirectory,
      environment: env,
    });
    expect(unpinTwo.exitCode).toBe(0);
    expect(JSON.parse(unpinTwo.stdout)).toMatchObject({
      ok: true,
      data: { id: "pack.topic.two", state: "unpinned", changed: true, pinnedCount: 2 },
    });

    // Drop pinned item (three) -> drops and unpins
    const dropThree = await invoke(["hint", "drop", "pack.topic.three", "--json"], {
      sessionsDirectory,
      environment: env,
    });
    expect(dropThree.exitCode).toBe(0);
    expect(JSON.parse(dropThree.stdout)).toMatchObject({
      ok: true,
      data: { id: "pack.topic.three", state: "dropped", changed: true, unpinned: true },
    });

    // List via explicit --host / --session overriding a different env
    const listJson = await invoke(
      ["hint", "list", "--host", "agy", "--session", "main-session", "--json"],
      {
        sessionsDirectory,
        environment: { LORELUM_HOST_KEY: "codex", LORELUM_HOST_SESSION_ID: "other-session" },
      },
    );
    expect(listJson.exitCode).toBe(0);
    const parsedList = JSON.parse(listJson.stdout) as {
      ok: true;
      data: {
        hostKey: string;
        sessionId: string;
        pinned: string[];
        items: Array<{ id: string; pinned: boolean }>;
        activeCount: number;
        historicalReadCount: number;
        hiddenCount: number;
      };
    };
    expect(parsedList.data.hostKey).toBe("agy");
    expect(parsedList.data.sessionId).toBe("main-session");
    expect(parsedList.data.pinned).toEqual(["pack.topic.one"]);
    expect(parsedList.data.items.map((item) => item.id)).toEqual([
      "pack.topic.one",
      "pack.topic.four",
      "pack.topic.two",
    ]);
    expect(parsedList.data.activeCount).toBe(3);
    expect(parsedList.data.historicalReadCount).toBe(4);
    expect(parsedList.data.hiddenCount).toBe(1);

    const listText = await invoke(["hint", "list"], { sessionsDirectory, environment: env });
    expect(listText.exitCode).toBe(0);
    expect(listText.stdout).toContain("Active hints: 3 (pinned: 1/3, hidden: 1)");
    expect(listText.stdout).toContain("- [pinned] pack.topic.one — Title one");
    expect(listText.stdout).toContain("- pack.topic.four — Title four");

    // Clear resets active working set without altering practice-reads.jsonl
    const clearText = await invoke(["hint", "clear"], { sessionsDirectory, environment: env });
    expect(clearText.exitCode).toBe(0);
    expect(clearText.stdout).toContain("Cleared 3 active hints for session agy/main-session.");
    expect(await readFile(readsPath, "utf8")).toBe(originalReads);

    const afterClear = await invoke(["hint", "list", "--json"], {
      sessionsDirectory,
      environment: env,
    });
    expect(JSON.parse(afterClear.stdout)).toMatchObject({
      ok: true,
      data: { activeCount: 0, pinned: [], historicalReadCount: 4, hiddenCount: 4 },
    });

    // Re-reading a previously dropped/cleared Practice re-activates it
    await appendRead(sessionsDirectory, session, makeHint("three"));
    const afterReread = await invoke(["hint", "list", "--json"], {
      sessionsDirectory,
      environment: env,
    });
    expect(JSON.parse(afterReread.stdout)).toMatchObject({
      ok: true,
      data: {
        activeCount: 1,
        items: [{ id: "pack.topic.three", pinned: false }],
        historicalReadCount: 5,
        hiddenCount: 3,
      },
    });
  });

  test("appends trigger reset boundary when auto-triggers.jsonl exists (even with 0 active reads) and reports partial success on reset failure", async () => {
    const sessionsDirectory = await makeSessionsDir();
    const session: SessionRef = { hostKey: "agy", sessionId: "trigger-clear" };
    const env = { LORELUM_HOST_KEY: "agy", LORELUM_HOST_SESSION_ID: "trigger-clear" };
    const sessionDir = join(sessionsDirectory, session.hostKey, session.sessionId);
    await mkdir(sessionDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      await chmod(join(sessionsDirectory, session.hostKey), 0o700);
      await chmod(sessionDir, 0o700);
    }

    const auditPath = join(sessionDir, AUTO_TRIGGERS_FILENAME);
    await writeFile(
      auditPath,
      `${JSON.stringify({
        schemaVersion: 1,
        type: "trigger",
        at: "2026-12-17T00:00:00.000Z",
        hostKey: session.hostKey,
        sessionId: session.sessionId,
        practiceId: "pack.rule.one",
        contentDigest: "sha256:d1",
        packName: "pack",
        origin: "store",
        requestedMode: "hint",
        effectiveMode: "hint",
        charsInjected: 0,
      })}\n`,
      { mode: 0o600 },
    );
    if (process.platform !== "win32") await chmod(auditPath, 0o600);

    // Even with clearedCount === 0, clear appends a reset boundary to existing auto-triggers.jsonl.
    const clearOk = await invoke(["hint", "clear", "--json"], {
      sessionsDirectory,
      environment: env,
    });
    expect(clearOk.exitCode).toBe(0);
    expect(JSON.parse(clearOk.stdout)).toMatchObject({
      ok: true,
      data: { clearedCount: 0, state: "cleared" },
    });
    const lines = (await readFile(auditPath, "utf8")).trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[1]!)).toMatchObject({
      schemaVersion: 1,
      type: "reset",
      hostKey: "agy",
      sessionId: "trigger-clear",
      reason: "hint-clear",
    });

    // If auto-triggers.jsonl cannot be safely written after read hints clear, report partial success accurately.
    await appendRead(sessionsDirectory, session, makeHint("partial"));
    const lockPath = join(sessionDir, AUTO_TRIGGERS_LOCK_FILENAME);
    if (process.platform !== "win32") {
      await chmod(auditPath, 0o644);
      try {
        const partial = await invoke(["hint", "clear", "--json"], {
          sessionsDirectory,
          environment: env,
        });
        expect(partial.exitCode).toBe(2);
        const parsed = JSON.parse(partial.stdout) as {
          ok: false;
          error: { code: string; message: string };
        };
        expect(parsed.error.code).toBe("hint.write-failed");
        expect(parsed.error.message).toContain("Cleared session read hints");
        expect(parsed.error.message).not.toContain("No changes were applied");
      } finally {
        await chmod(auditPath, 0o600);
        await rm(lockPath, { force: true });
      }
    }
  });
});
