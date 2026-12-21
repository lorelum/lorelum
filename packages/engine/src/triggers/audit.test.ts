import { afterEach, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ensurePrivateSessionDirectory, type SessionRef } from "../sessions";
import {
  AUTO_TRIGGERS_FILENAME,
  AUTO_TRIGGERS_LOCK_FILENAME,
  appendPrivateTriggerJsonlLines,
  appendTriggerResetIfExists,
  readTriggerAuditPhaseSnapshot,
  withSessionTriggerLock,
} from "./audit";
import { phaseTriggerKey } from "./state";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeSessionsDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "lore-trigger-audit-"));
  tempDirs.push(root);
  const sessionsDir = join(root, "sessions");
  await mkdir(sessionsDir, { mode: 0o700 });
  return sessionsDir;
}

describe("auto-triggers.jsonl audit & reset", () => {
  test("does not create session dir, audit file, or lockfile when absent", async () => {
    const sessionsDir = await makeSessionsDir();
    const session: SessionRef = { hostKey: "agy", sessionId: "fresh-session" };

    const snap = await readTriggerAuditPhaseSnapshot(sessionsDir, session);
    expect(snap.auditState).toBe("ready");
    expect(snap.deliveredKeys.size).toBe(0);
    expect(snap.phaseInjectedChars).toBe(0);

    const resetWritten = await appendTriggerResetIfExists(sessionsDir, session, "hint-clear");
    expect(resetWritten).toBe(false);
    await expect(lstat(join(sessionsDir, "agy", "fresh-session"))).rejects.toThrow();
  });

  test("repairs missing trailing newline before appending gate/reset and ignores malformed or foreign-session lines", async () => {
    const sessionsDir = await makeSessionsDir();
    const session: SessionRef = { hostKey: "agy", sessionId: "conv-1" };
    const dir = await ensurePrivateSessionDirectory(sessionsDir, session);
    const auditPath = join(dir, AUTO_TRIGGERS_FILENAME);

    // Seed a valid record, a foreign-session record, an invalid reset, and a truncated tail line WITHOUT '\n'.
    const validFirst = JSON.stringify({
      schemaVersion: 1,
      type: "trigger",
      at: "2026-12-17T00:00:00.000Z",
      hostKey: "agy",
      sessionId: "conv-1",
      practiceId: "pack.rule.first",
      contentDigest: "sha256:d1",
      packName: "pack",
      origin: "store",
      requestedMode: "inject",
      effectiveMode: "inject",
      charsInjected: 400,
    });
    const foreignSession = JSON.stringify({
      schemaVersion: 1,
      type: "trigger",
      at: "2026-12-17T00:00:01.000Z",
      hostKey: "agy",
      sessionId: "CONV-1",
      practiceId: "pack.rule.foreign",
      contentDigest: "sha256:df",
      packName: "pack",
      origin: "store",
      requestedMode: "inject",
      effectiveMode: "inject",
      charsInjected: 999,
    });
    const invalidReset = JSON.stringify({
      schemaVersion: 1,
      type: "reset",
      at: "2026-12-17T00:00:02.000Z",
      hostKey: "agy",
      sessionId: "conv-1",
      reason: "bogus-reason",
    });
    await writeFile(
      auditPath,
      `${validFirst}\n${foreignSession}\n${invalidReset}\n{"schemaVersion":1,"type":"trigger","truncated":`,
      { mode: 0o600 },
    );
    if (process.platform !== "win32") await chmod(auditPath, 0o600);

    // Append a gate record after the torn tail line -> newline guard must keep it parseable.
    const gateLine = JSON.stringify({
      schemaVersion: 1,
      type: "trigger",
      at: "2026-12-17T00:00:03.000Z",
      hostKey: "agy",
      sessionId: "conv-1",
      practiceId: "pack.rule.gate",
      contentDigest: "sha256:dg",
      packName: "pack",
      origin: "store",
      requestedMode: "gate",
      effectiveMode: "gate",
      charsInjected: 0,
    });
    await appendPrivateTriggerJsonlLines(dir, [gateLine]);

    const beforeReset = await readTriggerAuditPhaseSnapshot(sessionsDir, session);
    expect(beforeReset.auditState).toBe("ready");
    expect(beforeReset.deliveredKeys.has(phaseTriggerKey("pack.rule.first", "sha256:d1"))).toBe(
      true,
    );
    expect(beforeReset.deliveredKeys.has(phaseTriggerKey("pack.rule.gate", "sha256:dg"))).toBe(
      true,
    );
    expect(beforeReset.deliveredKeys.has(phaseTriggerKey("pack.rule.foreign", "sha256:df"))).toBe(
      false,
    );
    expect(beforeReset.phaseInjectedChars).toBe(400);

    // Append reset boundary -> clears phase dedup & budget while keeping full history in file.
    expect(await appendTriggerResetIfExists(sessionsDir, session, "hint-clear")).toBe(true);
    const afterReset = await readTriggerAuditPhaseSnapshot(sessionsDir, session);
    expect(afterReset.auditState).toBe("ready");
    expect(afterReset.deliveredKeys.size).toBe(0);
    expect(afterReset.phaseInjectedChars).toBe(0);

    const rawAfter = await readFile(auditPath, "utf8");
    expect(rawAfter).toContain("pack.rule.first");
    expect(rawAfter).toContain('"type":"reset"');
    await expect(lstat(join(dir, AUTO_TRIGGERS_LOCK_FILENAME))).rejects.toThrow();
  });

  test("ignores impossible timestamps and incomplete trigger records, and keeps stale-lock release ownership-safe", async () => {
    const sessionsDir = await makeSessionsDir();
    const session: SessionRef = { hostKey: "agy", sessionId: "conv-strict" };
    const dir = await ensurePrivateSessionDirectory(sessionsDir, session);
    const auditPath = join(dir, AUTO_TRIGGERS_FILENAME);

    await writeFile(
      auditPath,
      [
        JSON.stringify({
          schemaVersion: 1,
          type: "trigger",
          at: "2026-12-17T00:00:00.000Z",
          hostKey: "agy",
          sessionId: "conv-strict",
          practiceId: "pack.rule.keep",
          contentDigest: "sha256:k1",
          packName: "pack",
          origin: "store",
          requestedMode: "inject",
          effectiveMode: "inject",
          charsInjected: 120,
        }),
        JSON.stringify({
          schemaVersion: 1,
          type: "reset",
          at: "2026-99-99T99:99:99Z",
          hostKey: "agy",
          sessionId: "conv-strict",
          reason: "hint-clear",
        }),
        JSON.stringify({
          schemaVersion: 1,
          type: "trigger",
          at: "2026-12-17T00:01:00.000Z",
          hostKey: "agy",
          sessionId: "conv-strict",
          practiceId: "pack.rule.bad",
          contentDigest: "sha256:bad",
          effectiveMode: "inject",
          charsInjected: 500,
        }),
      ].join("\n") + "\n",
      { mode: 0o600 },
    );
    if (process.platform !== "win32") await chmod(auditPath, 0o600);

    const snap = await readTriggerAuditPhaseSnapshot(sessionsDir, session);
    expect(snap.deliveredKeys.has(phaseTriggerKey("pack.rule.keep", "sha256:k1"))).toBe(true);
    expect(snap.deliveredKeys.has(phaseTriggerKey("pack.rule.bad", "sha256:bad"))).toBe(false);
    expect(snap.phaseInjectedChars).toBe(120);

    const lockPath = join(dir, AUTO_TRIGGERS_LOCK_FILENAME);
    await writeFile(
      lockPath,
      '{"pid":1,"token":"old-crashed","createdAt":"2020-01-01T00:00:00Z"}\n',
      { mode: 0o600 },
    );
    const past = new Date(Date.now() - 10_000);
    await utimes(lockPath, past, past);

    let inCritical = 0;
    let maxConcurrent = 0;
    await Promise.all([
      withSessionTriggerLock(
        dir,
        async () => {
          inCritical += 1;
          maxConcurrent = Math.max(maxConcurrent, inCritical);
          await new Promise((r) => setTimeout(r, 25));
          inCritical -= 1;
        },
        { timeoutMs: 500, retryDelayMs: 5, staleLockMs: 1_000 },
      ),
      withSessionTriggerLock(
        dir,
        async () => {
          inCritical += 1;
          maxConcurrent = Math.max(maxConcurrent, inCritical);
          await new Promise((r) => setTimeout(r, 25));
          inCritical -= 1;
        },
        { timeoutMs: 500, retryDelayMs: 5, staleLockMs: 1_000 },
      ),
    ]);
    expect(maxConcurrent).toBe(1);
    await expect(lstat(lockPath)).rejects.toThrow();
  });
});
