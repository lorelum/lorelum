import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  HINT_STATE_FILENAME,
  READS_FILENAME,
  ensurePrivateSessionDirectory,
  loadSessionHintSnapshot,
  type SessionRef,
} from "./index";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeSessionsRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "lore-engine-sessions-"));
  tempDirs.push(root);
  const sessionsDir = join(root, "sessions");
  await mkdir(sessionsDir, { mode: 0o700 });
  return sessionsDir;
}

function readLine(session: SessionRef, id: string, digest: string): string {
  return JSON.stringify({
    hostKey: session.hostKey,
    sessionId: session.sessionId,
    cwd: "/workspace/app",
    readAt: "2026-12-17T00:00:00.000Z",
    hint: { id, digest, title: `Title for ${id}` },
  });
}

describe("loadSessionHintSnapshot", () => {
  test("returns latest contentDigest per active read and excludes re-read items from droppedIds", async () => {
    const sessionsDir = await makeSessionsRoot();
    const session: SessionRef = { hostKey: "agy", sessionId: "conv-1" };
    const dir = await ensurePrivateSessionDirectory(sessionsDir, session);

    const readsPath = join(dir, READS_FILENAME);
    const statePath = join(dir, HINT_STATE_FILENAME);
    await writeFile(
      readsPath,
      [
        readLine(session, "pack.rule.a", "sha256:v1"),
        readLine(session, "pack.rule.b", "sha256:b1"),
        // Re-read rule.a at v2 after dropping at line 2
        readLine(session, "pack.rule.a", "sha256:v2"),
      ].join("\n") + "\n",
      { mode: 0o600 },
    );
    await writeFile(
      statePath,
      JSON.stringify({
        clearedBeforeLine: 0,
        droppedBeforeLine: { "pack.rule.a": 2, "pack.rule.b": 2 },
        pinned: [],
      }),
      { mode: 0o600 },
    );
    if (process.platform !== "win32") {
      await chmod(readsPath, 0o600);
      await chmod(statePath, 0o600);
    }

    const snapshot = await loadSessionHintSnapshot(sessionsDir, session);
    expect(snapshot.activeReadDigests.get("pack.rule.a")).toBe("sha256:v2");
    expect(snapshot.activeReadDigests.has("pack.rule.b")).toBe(false);
    expect(snapshot.droppedIds.has("pack.rule.a")).toBe(false);
    expect(snapshot.droppedIds.has("pack.rule.b")).toBe(true);
  });

  test("returns empty snapshot when session directory does not exist without creating it", async () => {
    const sessionsDir = await makeSessionsRoot();
    const snapshot = await loadSessionHintSnapshot(sessionsDir, {
      hostKey: "codex",
      sessionId: "missing",
    });
    expect(snapshot.activeReadDigests.size).toBe(0);
    expect(snapshot.droppedIds.size).toBe(0);
  });
});
