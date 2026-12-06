import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createSessionService } from "../sessions/service";
import { createPracticeHintService } from "./service";
import {
  clearHintWorkingSet,
  dropHintFromWorkingSet,
  HintWorkingSetError,
  loadHintWorkingSet,
  MAX_PINNED_HINTS,
  pinHintInWorkingSet,
  unpinHintInWorkingSet,
} from "./working-set";

async function temporaryDirectory(): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), "lorelum-hint-working-set-")));
}

function sampleHint(id: string) {
  return {
    id,
    digest: `digest-${id}`,
    title: `Title for ${id}`,
    appliesWhen: `When working on ${id}`,
  };
}

describe("session hint working set", () => {
  test("returns empty view and avoids creating directories for empty sessions", async () => {
    const dir = await temporaryDirectory();
    try {
      const sessionsDirectory = join(dir, "sessions");
      const sessions = createSessionService({ sessionsDirectory });
      const session = { hostKey: "agy", sessionId: "empty-session" } as const;

      expect(await loadHintWorkingSet(sessions, session)).toEqual({
        items: [],
        pinned: [],
        historicalReadCount: 0,
        hiddenCount: 0,
        lineCount: 0,
      });
      expect(await clearHintWorkingSet(sessions, session)).toEqual({
        clearedCount: 0,
        clearedBeforeLine: 0,
      });
      expect(await dropHintFromWorkingSet(sessions, session, "pack.a")).toEqual({
        id: "pack.a",
        changed: false,
        unpinned: false,
      });
      expect(await unpinHintInWorkingSet(sessions, session, "pack.a")).toEqual({
        id: "pack.a",
        changed: false,
        pinnedCount: 0,
      });
      await expect(pinHintInWorkingSet(sessions, session, "pack.a")).rejects.toMatchObject({
        name: "HintWorkingSetError",
        code: "hint.not-found",
      });
      await expect(stat(sessionsDirectory)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("supports pin priority, pin limit, unpin, drop, clear, and re-activation on subsequent lore get", async () => {
    const dir = await temporaryDirectory();
    try {
      const sessionsDirectory = join(dir, "sessions");
      const sessions = createSessionService({ sessionsDirectory });
      const service = createPracticeHintService({ sessions });
      const session = { hostKey: "agy", sessionId: "long-conv" } as const;

      for (const id of ["pack.one", "pack.two", "pack.three", "pack.four", "pack.five"]) {
        // eslint-disable-next-line no-await-in-loop -- Preserve exact append order.
        await service.recordSuccessfulGet("/workspace", sampleHint(id), session);
      }

      // Pin older item pack.one and pack.two -> they move ahead of recent reads.
      expect(await pinHintInWorkingSet(sessions, session, "pack.one")).toEqual({
        id: "pack.one",
        changed: true,
        pinnedCount: 1,
      });
      expect(await pinHintInWorkingSet(sessions, session, "pack.one")).toEqual({
        id: "pack.one",
        changed: false,
        pinnedCount: 1,
      });
      expect(await pinHintInWorkingSet(sessions, session, "pack.two")).toEqual({
        id: "pack.two",
        changed: true,
        pinnedCount: 2,
      });
      expect(await pinHintInWorkingSet(sessions, session, "pack.three")).toEqual({
        id: "pack.three",
        changed: true,
        pinnedCount: MAX_PINNED_HINTS,
      });
      await expect(pinHintInWorkingSet(sessions, session, "pack.four")).rejects.toThrow(
        HintWorkingSetError,
      );
      await expect(pinHintInWorkingSet(sessions, session, "pack.four")).rejects.toMatchObject({
        code: "hint.pin-limit",
      });

      // Backend readRecentHints reflects pin order while keeping plain ReadHint shape.
      const recentAfterPin = await service.readRecentHints("agy", "long-conv");
      expect(recentAfterPin.map((h) => h.id)).toEqual([
        "pack.one",
        "pack.two",
        "pack.three",
        "pack.five",
        "pack.four",
      ]);
      expect("pinned" in recentAfterPin[0]!).toBe(false);

      // Unpin pack.three keeps it active in normal recent order.
      expect(await unpinHintInWorkingSet(sessions, session, "pack.three")).toEqual({
        id: "pack.three",
        changed: true,
        pinnedCount: 2,
      });
      expect((await service.readRecentHints("agy", "long-conv")).map((h) => h.id)).toEqual([
        "pack.one",
        "pack.two",
        "pack.five",
        "pack.four",
        "pack.three",
      ]);

      // Drop a pinned item removes it from both active and pinned.
      expect(await dropHintFromWorkingSet(sessions, session, "pack.two")).toEqual({
        id: "pack.two",
        changed: true,
        unpinned: true,
      });
      const afterDrop = await loadHintWorkingSet(sessions, session);
      expect(afterDrop.items.map((h) => h.id)).toEqual([
        "pack.one",
        "pack.five",
        "pack.four",
        "pack.three",
      ]);
      expect(afterDrop.pinned).toEqual(["pack.one"]);
      expect(afterDrop.hiddenCount).toBe(1);

      // Re-reading pack.two brings it back automatically without rewriting practice-reads.jsonl.
      await service.recordSuccessfulGet("/workspace", sampleHint("pack.two"), session);
      expect((await service.readRecentHints("agy", "long-conv")).map((h) => h.id)).toEqual([
        "pack.one",
        "pack.two",
        "pack.five",
        "pack.four",
        "pack.three",
      ]);

      // Clear hides all prior lines while preserving append-only practice-reads.jsonl.
      const readsPath = join(sessionsDirectory, "agy", "long-conv", "practice-reads.jsonl");
      const rawReadsBeforeClear = await readFile(readsPath, "utf8");
      const clearResult = await clearHintWorkingSet(sessions, session);
      expect(clearResult).toEqual({ clearedCount: 5, clearedBeforeLine: 6 });
      expect(await readFile(readsPath, "utf8")).toBe(rawReadsBeforeClear);
      expect(await service.readRecentHints("agy", "long-conv")).toEqual([]);

      // New read after clear becomes active immediately.
      await service.recordSuccessfulGet("/workspace", sampleHint("pack.six"), session);
      const afterNewRead = await loadHintWorkingSet(sessions, session);
      expect(afterNewRead.items.map((h) => h.id)).toEqual(["pack.six"]);
      expect(afterNewRead.historicalReadCount).toBe(7);
      expect(afterNewRead.hiddenCount).toBe(5);

      const statePath = join(sessionsDirectory, "agy", "long-conv", "hint-state.json");
      if (process.platform !== "win32") {
        expect((await stat(statePath)).mode & 0o077).toBe(0);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("falls back cleanly when hint-state.json is corrupt or reads file was truncated", async () => {
    const dir = await temporaryDirectory();
    try {
      const sessionsDirectory = join(dir, "sessions");
      const sessions = createSessionService({ sessionsDirectory });
      const service = createPracticeHintService({ sessions });
      const session = { hostKey: "codex", sessionId: "recover-session" } as const;

      await service.recordSuccessfulGet("/workspace", sampleHint("pack.alpha"), session);
      await service.recordSuccessfulGet("/workspace", sampleHint("pack.beta"), session);
      await clearHintWorkingSet(sessions, session);
      expect(await service.readRecentHints("codex", "recover-session")).toEqual([]);

      const statePath = join(sessionsDirectory, "codex", "recover-session", "hint-state.json");
      await writeFile(statePath, "{corrupt json", "utf8");
      expect((await service.readRecentHints("codex", "recover-session")).map((h) => h.id)).toEqual([
        "pack.beta",
        "pack.alpha",
      ]);

      // Invalid field inside otherwise parseable JSON falls back completely to empty state.
      await writeFile(
        statePath,
        JSON.stringify({ clearedBeforeLine: 1, droppedBeforeLine: {}, pinned: false }),
        "utf8",
      );
      expect((await service.readRecentHints("codex", "recover-session")).map((h) => h.id)).toEqual([
        "pack.beta",
        "pack.alpha",
      ]);

      // Truncating practice-reads.jsonl below clearedBeforeLine resets the stale watermark.
      await writeFile(
        statePath,
        JSON.stringify({
          clearedBeforeLine: 99,
          droppedBeforeLine: { "pack.alpha": 99 },
          pinned: [],
        }),
        "utf8",
      );
      expect((await service.readRecentHints("codex", "recover-session")).map((h) => h.id)).toEqual([
        "pack.beta",
        "pack.alpha",
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("does not clear another session on case-insensitive filesystems or expose cleared hints during atomic replacement", async () => {
    const dir = await temporaryDirectory();
    try {
      const sessionsDirectory = join(dir, "sessions");
      const sessions = createSessionService({ sessionsDirectory });
      const service = createPracticeHintService({ sessions });
      const original = { hostKey: "agy", sessionId: "Case-Session" } as const;
      const differentCase = { hostKey: "agy", sessionId: "case-session" } as const;

      await service.recordSuccessfulGet("/workspace", sampleHint("pack.one"), original);
      await service.recordSuccessfulGet("/workspace", sampleHint("pack.two"), original);

      // Clearing a different-case session ID must not overwrite Case-Session's working set.
      expect(await clearHintWorkingSet(sessions, differentCase)).toEqual({
        clearedCount: 0,
        clearedBeforeLine: 0,
      });
      expect((await service.readRecentHints("agy", "Case-Session")).map((h) => h.id)).toEqual([
        "pack.two",
        "pack.one",
      ]);

      // Concurrent idempotent clears must not cause readers to reject unlinked inodes during rename.
      await clearHintWorkingSet(sessions, original);
      let writing = true;
      const runWrites = async (remaining: number): Promise<void> => {
        if (remaining <= 0) {
          writing = false;
          return;
        }
        await clearHintWorkingSet(sessions, original);
        await runWrites(remaining - 1);
      };
      let leaked = 0;
      const runReads = async (): Promise<void> => {
        if (!writing) return;
        const view = await loadHintWorkingSet(sessions, original);
        if (view.items.length > 0) leaked += 1;
        await runReads();
      };
      await Promise.all([runWrites(40), runReads()]);
      expect(leaked).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
