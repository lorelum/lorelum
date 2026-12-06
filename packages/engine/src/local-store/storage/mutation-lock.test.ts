import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { StoreBusyError } from "./errors";
import {
  acquireMutationLock,
  lockPath,
  parseLockRecord,
  reclaimStaleMutationLock,
} from "./mutation-lock";

async function withRoot(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "lorelum-lock-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function readOwner(root: string) {
  const dir = lockPath(root);
  const entries = await readdir(dir);
  const ownerFile = entries.find(
    (name) => name === "owner.json" || (name.startsWith("owner-") && name.endsWith(".json")),
  );
  if (ownerFile === undefined) throw new Error("No owner file in lock directory");
  return parseLockRecord(await readFile(join(dir, ownerFile), "utf8"), dir);
}

async function spawnExitedChildPid(): Promise<number> {
  const child = Bun.spawn([process.execPath, "-e", "process.exit(0)"], {
    stdout: "ignore",
    stderr: "ignore",
  });
  await child.exited;
  return child.pid;
}

test("mutation lock round-trips and releases", async () => {
  await withRoot(async (root) => {
    const handle = await acquireMutationLock(root);
    const record = await readOwner(root);
    expect(record.pid).toBe(process.pid);
    expect(record.ownerToken).toMatch(/[0-9a-f-]{36}/);
    await handle.release();
    await expect(readOwner(root)).rejects.toThrow();
  });
});

test("mutation lock is exclusive across handles", async () => {
  await withRoot(async (root) => {
    const first = await acquireMutationLock(root);
    await expect(
      acquireMutationLock(root, { waitMs: 120, pollIntervalMs: 15 }),
    ).rejects.toBeInstanceOf(StoreBusyError);
    await first.release();
    const second = await acquireMutationLock(root);
    await second.release();
  });
});

test("mutation lock reclaims a stale lock whose holder is gone", async () => {
  const deadPid = await spawnExitedChildPid();
  await withRoot(async (root) => {
    await mkdir(lockPath(root), { recursive: true });
    await writeFile(
      join(lockPath(root), "owner-dead-holder.json"),
      JSON.stringify({
        pid: deadPid,
        startedAt: new Date().toISOString(),
        ownerToken: "dead-holder",
      }),
      "utf8",
    );
    const handle = await acquireMutationLock(root);
    const record = await readOwner(root);
    expect(record.pid).toBe(process.pid);
    await handle.release();
  });
});

test("mutation lock release never clobbers a newer holder", async () => {
  await withRoot(async (root) => {
    const first = await acquireMutationLock(root);
    await writeFile(
      join(lockPath(root), "owner-other-holder.json"),
      JSON.stringify({
        pid: 424242,
        startedAt: new Date().toISOString(),
        ownerToken: "other-holder",
      }),
      "utf8",
    );
    await first.release();
    const record = await readOwner(root);
    expect(record.pid).toBe(424242);
  });
});

test("mutation lock recovers from an interrupted acquire or reclaim leaving an empty .lock dir", async () => {
  await withRoot(async (root) => {
    await mkdir(lockPath(root), { recursive: true });
    await writeFile(join(lockPath(root), "owner.tmp-crashed"), "partial", "utf8");
    const oldTime = new Date(Date.now() - 5_000);
    await utimes(lockPath(root), oldTime, oldTime);

    const handle = await acquireMutationLock(root, { waitMs: 500, pollIntervalMs: 15 });
    const record = await readOwner(root);
    expect(record.pid).toBe(process.pid);
    await handle.release();
  });
});

test("concurrent stale reclaimers elect one remover and preserve the next holder", async () => {
  const deadPid = await spawnExitedChildPid();
  await withRoot(async (root) => {
    await mkdir(lockPath(root), { recursive: true });
    await writeFile(
      join(lockPath(root), "owner-crashed-owner.json"),
      JSON.stringify({
        pid: deadPid,
        startedAt: new Date().toISOString(),
        ownerToken: "crashed-owner",
      }),
      "utf8",
    );

    const moduleUrl = new URL("./mutation-lock.ts", import.meta.url).href;
    const childScript = `
      const lock = await import(${JSON.stringify(moduleUrl)});
      const result = await lock.reclaimStaleMutationLock(process.argv[1]);
      process.stdout.write(JSON.stringify(result));
    `;
    const children = Array.from({ length: 4 }, () =>
      Bun.spawn([process.execPath, "-e", childScript, root], {
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const outcomes = await Promise.all(
      children.map(async (child) => {
        const [exitCode, output] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
        ]);
        if (exitCode !== 0) {
          throw new Error(
            `stale reclaimer exited ${exitCode}: ${await new Response(child.stderr).text()}`,
          );
        }
        return JSON.parse(output.trim()) as boolean;
      }),
    );
    expect(outcomes.filter(Boolean)).toHaveLength(1);

    const next = await acquireMutationLock(root);
    const record = await readOwner(root);
    expect(record.pid).toBe(process.pid);
    expect(record.ownerToken).not.toBe("crashed-owner");
    await next.release();
  });
});

test("reclaim never evicts a live lock holder", async () => {
  await withRoot(async (root) => {
    const handle = await acquireMutationLock(root);
    expect(await reclaimStaleMutationLock(root)).toBe(false);
    expect((await readOwner(root)).pid).toBe(process.pid);
    await handle.release();
  });
});
