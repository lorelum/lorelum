import { describe, expect, test } from "bun:test";
import { appendFile, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgyCompactTracker } from "./agy-compact-cursor.js";

async function createTempDir(): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), "lorelum-agy-compact-")));
}

function line(record: Record<string, unknown>): string {
  return `${JSON.stringify(record)}\n`;
}

describe("createAgyCompactTracker", () => {
  test("does not create a cursor or session directory when no CHECKPOINT is present", async () => {
    const dir = await createTempDir();
    try {
      const sessionsDirectory = join(dir, "sessions");
      const transcriptPath = join(dir, "transcript_full.jsonl");
      await writeFile(
        transcriptPath,
        [
          line({ step_index: 0, type: "USER_INPUT", content: "hello" }),
          line({
            step_index: 1,
            type: "GENERIC",
            content: 'Output mentioning type: "CHECKPOINT" inside tool text',
          }),
        ].join(""),
        "utf8",
      );

      const tracker = createAgyCompactTracker({ sessionsDirectory });
      const result = await tracker.check({ hostKey: "agy", sessionId: "conv-1" }, transcriptPath);
      expect(result).toEqual({ needsRecovery: false });
      await expect(stat(sessionsDirectory)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("recovers on first CHECKPOINT, stays quiet on ordinary turns, and recovers again on second CHECKPOINT", async () => {
    const dir = await createTempDir();
    try {
      const sessionsDirectory = join(dir, "sessions");
      const transcriptPath = join(dir, "transcript_full.jsonl");
      const session = { hostKey: "agy", sessionId: "conv-2" } as const;
      const tracker = createAgyCompactTracker({ sessionsDirectory, chunkBytes: 64 });

      await writeFile(
        transcriptPath,
        [
          line({ step_index: 0, type: "USER_INPUT", content: "start" }),
          line({ step_index: 12, type: "CHECKPOINT", content: "summary #1" }),
          line({ step_index: 13, type: "USER_INPUT", content: "continue" }),
        ].join(""),
        "utf8",
      );

      const first = await tracker.check(session, transcriptPath);
      expect(first.needsRecovery).toBe(true);
      expect(first.nextCursor?.lastCheckpointStep).toBe(12);
      expect(first.nextCursor?.offset).toBe((await stat(transcriptPath)).size);

      await tracker.commit(session, first.nextCursor!);
      const cursorPath = join(sessionsDirectory, "agy", "conv-2", "compact-cursor.json");
      const persisted = JSON.parse(await readFile(cursorPath, "utf8")) as {
        offset: number;
        lastCheckpointStep: number;
      };
      expect(persisted).toEqual(first.nextCursor!);
      if (process.platform !== "win32") {
        expect((await stat(cursorPath)).mode & 0o077).toBe(0);
      }

      await appendFile(
        transcriptPath,
        line({ step_index: 14, type: "PLANNER_RESPONSE", content: "working" }),
        "utf8",
      );
      expect(await tracker.check(session, transcriptPath)).toEqual({ needsRecovery: false });

      await appendFile(
        transcriptPath,
        line({ step_index: 25, type: "CHECKPOINT", content: "summary #2" }),
        "utf8",
      );
      const second = await tracker.check(session, transcriptPath);
      expect(second.needsRecovery).toBe(true);
      expect(second.nextCursor?.lastCheckpointStep).toBe(25);
      await tracker.commit(session, second.nextCursor!);
      expect(await tracker.check(session, transcriptPath)).toEqual({ needsRecovery: false });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("handles split lines across chunk boundaries, malformed lines, oversized non-checkpoint lines, and incomplete trailing flush", async () => {
    const dir = await createTempDir();
    try {
      const sessionsDirectory = join(dir, "sessions");
      const transcriptPath = join(dir, "transcript_full.jsonl");
      const session = { hostKey: "agy", sessionId: "conv-3" } as const;
      const tracker = createAgyCompactTracker({
        sessionsDirectory,
        chunkBytes: 32,
        maxLineBytes: 512,
      });

      const bigNoiseLine = line({ step_index: 1, type: "GENERIC", content: "x".repeat(700) });
      const brokenLine = '{"type":"CHECKPOINT","step_index":broken\n';
      const checkpointLine = line({
        step_index: 44,
        type: "CHECKPOINT",
        content: "split across multiple 32-byte chunks",
      });
      const partialTrailing = '{"type":"CHECKPOINT","step_index":99';

      await writeFile(
        transcriptPath,
        bigNoiseLine + brokenLine + checkpointLine + partialTrailing,
        "utf8",
      );

      const first = await tracker.check(session, transcriptPath);
      expect(first.needsRecovery).toBe(true);
      expect(first.nextCursor?.lastCheckpointStep).toBe(44);
      // Unterminated trailing line must not be consumed yet.
      expect(first.nextCursor?.offset).toBe(
        Buffer.byteLength(bigNoiseLine + brokenLine + checkpointLine, "utf8"),
      );
      await tracker.commit(session, first.nextCursor!);

      // Once the trailing line finishes flushing, the next check detects step 99.
      await appendFile(transcriptPath, "}\n", "utf8");
      const second = await tracker.check(session, transcriptPath);
      expect(second.needsRecovery).toBe(true);
      expect(second.nextCursor?.lastCheckpointStep).toBe(99);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("silently advances existing cursor offset after threshold and resets when transcript is truncated", async () => {
    const dir = await createTempDir();
    try {
      const sessionsDirectory = join(dir, "sessions");
      const transcriptPath = join(dir, "transcript_full.jsonl");
      const session = { hostKey: "agy", sessionId: "conv-4" } as const;
      const tracker = createAgyCompactTracker({
        sessionsDirectory,
        advanceThresholdBytes: 128,
      });

      await writeFile(transcriptPath, line({ step_index: 5, type: "CHECKPOINT" }), "utf8");
      const first = await tracker.check(session, transcriptPath);
      expect(first.needsRecovery).toBe(true);
      await tracker.commit(session, first.nextCursor!);

      await appendFile(
        transcriptPath,
        line({ step_index: 6, type: "GENERIC", content: "a".repeat(200) }),
        "utf8",
      );
      expect(await tracker.check(session, transcriptPath)).toEqual({ needsRecovery: false });
      const cursorPath = join(sessionsDirectory, "agy", "conv-4", "compact-cursor.json");
      const advanced = JSON.parse(await readFile(cursorPath, "utf8")) as {
        offset: number;
        lastCheckpointStep: number;
      };
      expect(advanced.lastCheckpointStep).toBe(5);
      expect(advanced.offset).toBe((await stat(transcriptPath)).size);

      // Truncating / replacing transcript with a smaller file resets offset & step cleanly.
      await writeFile(transcriptPath, line({ step_index: 2, type: "CHECKPOINT" }), "utf8");
      const afterTruncate = await tracker.check(session, transcriptPath);
      expect(afterTruncate.needsRecovery).toBe(true);
      expect(afterTruncate.nextCursor?.lastCheckpointStep).toBe(2);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("fails open when transcriptPath does not exist or cursor file is corrupt", async () => {
    const dir = await createTempDir();
    try {
      const sessionsDirectory = join(dir, "sessions");
      const session = { hostKey: "agy", sessionId: "conv-5" } as const;
      const tracker = createAgyCompactTracker({ sessionsDirectory });

      expect(await tracker.check(session, join(dir, "missing.jsonl"))).toEqual({
        needsRecovery: false,
      });

      const transcriptPath = join(dir, "transcript_full.jsonl");
      await writeFile(transcriptPath, line({ step_index: 7, type: "CHECKPOINT" }), "utf8");
      await tracker.commit(session, { offset: 0, lastCheckpointStep: 7 });
      await writeFile(
        join(sessionsDirectory, "agy", "conv-5", "compact-cursor.json"),
        "{corrupt",
        "utf8",
      );

      const healed = await tracker.check(session, transcriptPath);
      expect(healed.needsRecovery).toBe(true);
      expect(healed.nextCursor?.lastCheckpointStep).toBe(7);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
