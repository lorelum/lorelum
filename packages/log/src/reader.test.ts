import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createLogRecord } from "./record.js";
import { pruneManagedLogs, readManagedLogs } from "./reader.js";

test("reads only managed JSONL records and filters one trace", async () => {
  const root = await mkdtemp(join(tmpdir(), "lorelum-log-reader-"));
  try {
    const directory = join(root, "cli", "2026-09-18");
    await mkdir(directory, { recursive: true });
    const one = createLogRecord({
      level: "info",
      source: "cli.query",
      message: "completed",
      traceId: "00000000-0000-4000-8000-000000000101" as never,
      query: "one",
    });
    const two = createLogRecord({
      level: "debug",
      source: "cli.query",
      message: "completed",
      traceId: "00000000-0000-4000-8000-000000000102" as never,
      query: "two",
    });
    await writeFile(
      join(directory, "first.jsonl"),
      `${JSON.stringify(one)}\n${JSON.stringify(two)}\n`,
    );
    const result = await readManagedLogs({
      rootDirectory: root,
      traceId: one.traceId!,
    });
    expect(result.records).toHaveLength(1);
    expect(result.records[0]?.context).toMatchObject({ query: "one" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("prunes only expired managed JSONL files", async () => {
  const root = await mkdtemp(join(tmpdir(), "lorelum-log-prune-"));
  try {
    await mkdir(join(root, "cli"));
    const old = join(root, "cli", "old.jsonl");
    const current = join(root, "cli", "current.jsonl");
    await writeFile(old, "{}\n");
    await writeFile(current, "{}\n");
    const result = await pruneManagedLogs({
      rootDirectory: root,
      now: Date.now() + 2 * 86_400_000,
      maxAgeDays: 1,
    });
    expect(result.deletedFiles).toBe(2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("orders rotated siblings (.1 older than active .jsonl) when mtime matches", async () => {
  const root = await mkdtemp(join(tmpdir(), "lorelum-log-rotate-order-"));
  try {
    const dir = join(root, "cli");
    await mkdir(dir, { recursive: true });
    const older = createLogRecord({
      time: "2026-12-06T00:00:01.000Z",
      level: "info",
      source: "cli",
      message: "older-rotated",
    });
    const newer = createLogRecord({
      time: "2026-12-06T00:00:02.000Z",
      level: "info",
      source: "cli",
      message: "newer-active",
    });
    const backup = join(dir, "2026-12-06.jsonl.1");
    const active = join(dir, "2026-12-06.jsonl");
    await writeFile(backup, `${JSON.stringify(older)}\n`);
    await writeFile(active, `${JSON.stringify(newer)}\n`);
    const sameTime = new Date("2026-12-06T00:00:02.000Z");
    await utimes(backup, sameTime, sameTime);
    await utimes(active, sameTime, sameTime);

    const result = await readManagedLogs({ rootDirectory: root, limit: 1 });
    expect(result.records.map((r) => r.message)).toEqual(["newer-active"]);
    expect(result.truncated).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
