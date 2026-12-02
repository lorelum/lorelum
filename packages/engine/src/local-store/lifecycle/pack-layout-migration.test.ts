import { expect, test } from "bun:test";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createPackCandidate } from "../model";
import {
  createOperationJournalRecord,
  listOperationJournals,
  writeOperationJournal,
} from "../storage/journal/operation-journal";
import {
  createEmptyManifest,
  manifestPath,
  readManifest,
  writeManifest,
} from "../storage/manifest/manifest-store";
import { openLocalStoreRepository, sqlitePath } from "../storage/sqlite/database";
import { StoreNotFoundError } from "./errors";
import { createLocalStore } from "./local-store";
import { getEffectivePracticeWithPackRoots } from "./open";
import { migratePackLayout } from "./pack-layout-migration";
import type { InstallResult } from "./types";

const resources = "assets/badge.bin";
const tools = { name: "tools", version: "2.0.0", id: "test.original", bytes: [0, 255, 3] };
const prefixed = { name: "p-tools", version: "1.3.0", id: "test.prefixed", bytes: [17, 0, 72] };

function candidate(pack: typeof tools) {
  return createPackCandidate(
    {
      pack: { name: pack.name, version: pack.version },
      decisions: [],
      practices: [
        {
          id: pack.id,
          title: pack.name,
          stage: "api",
          tech_stack: ["typescript"],
          applies_when: "testing a Pack layout migration",
          body: `Read [the badge](resource:${resources}).\n`,
        },
      ],
    },
    { [pack.id]: "practices/material.md" },
    [{ sourcePath: resources, bytes: Uint8Array.from(pack.bytes) }],
  ).candidate;
}

async function withRoot(run: (rootPath: string) => Promise<void>): Promise<void> {
  const rootPath = await mkdtemp(join(tmpdir(), "lorelum-layout-"));
  try {
    await run(rootPath);
  } finally {
    await rm(rootPath, { recursive: true, force: true });
  }
}

async function installV1(rootPath: string) {
  const store = createLocalStore();
  await writeManifest(rootPath, { ...createEmptyManifest(), schemaVersion: 1 });
  await store.install({ rootPath }, candidate(tools));
  await store.install({ rootPath }, candidate(prefixed));
  return store;
}

/** Go through both list and the point-reader. A plausible-looking pathname is not enough. */
async function expectMaterials(rootPath: string, version: 1 | 2): Promise<void> {
  const store = createLocalStore();
  const details = await store.readInstalledPackDetails({ rootPath });
  const manifest = await readManifest(rootPath);
  expect(manifest.schemaVersion).toBe(version);
  await Promise.all(
    [tools, prefixed].map(async (pack) => {
      const key = version === 1 ? `p-${pack.name}` : pack.name;
      const packRoot = join(rootPath, "packs", key, "current");
      expect(details.packs.find((item) => item.name === pack.name)).toMatchObject({
        packRoot,
        version: pack.version,
      });
      const found = await store.getEffectivePracticeWithPackRoots({ rootPath }, pack.id);
      expect(found?.sources).toEqual([
        { packName: pack.name, sourcePath: "practices/material.md", packRoot },
      ]);
      expect([...(await readFile(join(found!.sources[0]!.packRoot, resources)))]).toEqual(
        pack.bytes,
      );
      const digest = manifest.packs.find((entry) => entry.packName === pack.name)!.artifactDigest;
      expect((await lstat(packRoot)).isSymbolicLink()).toBe(true);
      expect(await realpath(packRoot)).toBe(await realpath(join(rootPath, "packs", key, digest)));
      if (process.platform !== "win32") expect(await readlink(packRoot)).toBe(digest);
    }),
  );
}

async function databaseState(rootPath: string) {
  const repo = await openLocalStoreRepository(rootPath);
  try {
    return {
      snapshot: repo.readLocalStoreSnapshot(),
      revisions: repo.readEffectiveRevisionLog(0),
      notifications: repo.readPendingRevisionNotifications(),
    };
  } finally {
    repo.close();
  }
}

test("migration preserves overlapping installations, whole containers, sources and SQL revision history", async () => {
  await withRoot(async (rootPath) => {
    const store = await installV1(rootPath);
    // Old installation acquired a source before migration. The other has no provenance.
    await store.upgrade({ rootPath }, candidate(tools), [], {
      mode: "explicit",
      source: { kind: "directory" },
    });
    const before = await readManifest(rootPath);
    const sql = await databaseState(rootPath);
    const packs = join(rootPath, "packs");
    await writeFile(join(packs, "p-tools", "kept"), "extra bytes");
    await mkdir(join(packs, "tools")); // ordinary remove can leave an empty container
    await mkdir(join(packs, "unmanaged"));
    await writeFile(join(packs, "unmanaged", "current"), "not ours");
    await expectMaterials(rootPath, 1);
    // An absolute link is valid in v1 but will go stale (like a relocated
    // Windows junction). Exercise this repair even on POSIX test hosts.
    const oldRoot = join(packs, "p-tools", "current");
    const oldDigest = await realpath(oldRoot);
    await unlink(oldRoot);
    await symlink(oldDigest, oldRoot, process.platform === "win32" ? "junction" : "dir");

    // A real old-format operation was interrupted after manifest publish, before SQL commit.
    const uncommitted = {
      ...before,
      generation: before.generation + 1,
      packs: before.packs.slice(1),
    };
    await writeOperationJournal(
      rootPath,
      createOperationJournalRecord("uninstall", before, uncommitted),
    );
    await writeManifest(rootPath, uncommitted);
    expect(await migratePackLayout(rootPath)).toEqual({ layoutVersion: 2, migrated: 2 });
    const target = await readManifest(rootPath);
    expect(target).toEqual({
      ...before,
      schemaVersion: 2,
      generation: before.generation + 1,
      packs: before.packs.map((p) => ({ ...p, storageKey: p.packName })),
    });
    expect(target.packs.find((p) => p.packName === "tools")?.updateSource).toEqual({
      kind: "directory",
    });
    expect(await readFile(join(packs, "tools", "kept"), "utf8")).toBe("extra bytes");
    expect(await readFile(join(packs, "unmanaged", "current"), "utf8")).toBe("not ours");
    await expect(lstat(join(packs, "p-p-tools"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await databaseState(rootPath)).toEqual({
      ...sql,
      snapshot: {
        ...sql.snapshot!,
        metadata: { ...sql.snapshot!.metadata, generation: target.generation },
        activePacks: sql.snapshot!.activePacks.map((p) => ({ ...p, storageKey: p.packName })),
      },
    });
    await expectMaterials(rootPath, 2);
    expect(await migratePackLayout(rootPath)).toEqual({ layoutVersion: 2, migrated: 0 });
    expect(await readManifest(rootPath)).toEqual(target);
  });
});

// Each seam follows a real rename/commit/publication. Closing the interrupted invocation
// leaves exactly its on-disk state; a new Store instance must decide from SQLite alone.
for (const [failure, image] of [
  ["journal", 1],
  ["staged:p-tools", 1],
  ["staged:tools", 1],
  ["committed", 2],
  ["published:p-tools", 2],
  ["published:tools", 2],
  ["manifest", 2],
  ["cleaned", 2],
  ["cleared", 2],
] as const) {
  test(`interruption after ${failure} converges to v${image}`, async () => {
    await withRoot(async (rootPath) => {
      await installV1(rootPath);
      const before = await readManifest(rootPath);
      await expect(
        migratePackLayout(rootPath, (step, name) => {
          if ((name ? `${step}:${name}` : step) === failure) throw new Error("interrupted");
        }),
      ).rejects.toThrow("interrupted");
      const [id] = await listOperationJournals(rootPath);
      expect(!!id).toBe(failure !== "cleared");
      const disk = await readManifest(rootPath);
      expect(disk.schemaVersion).toBe(["manifest", "cleaned", "cleared"].includes(failure) ? 2 : 1);
      expect((await databaseState(rootPath)).snapshot!.metadata.generation).toBe(
        before.generation + (image === 2 ? 1 : 0),
      );
      // In particular, after both stages no public old key has been reused yet.
      if (failure === "staged:tools" || failure === "committed") {
        await Promise.all(
          before.packs.map(async (entry) => {
            await expect(lstat(join(rootPath, "packs", entry.storageKey))).rejects.toMatchObject({
              code: "ENOENT",
            });
            const slot = join(
              rootPath,
              "packs",
              `.migrate-${id}`,
              entry.packName,
              entry.artifactDigest,
            );
            expect([...(await readFile(join(slot, resources)))]).toEqual(
              entry.packName === "tools" ? tools.bytes : prefixed.bytes,
            );
          }),
        );
      }
      await expectMaterials(rootPath, image);
      expect(await listOperationJournals(rootPath)).toEqual([]);
      if (id)
        await expect(lstat(join(rootPath, "packs", `.migrate-${id}`))).rejects.toMatchObject({
          code: "ENOENT",
        });
      expect(await migratePackLayout(rootPath)).toEqual({
        layoutVersion: 2,
        migrated: image === 1 ? 2 : 0,
      });
    });
  });
}

test("a point reader whose old pathname changes ownership retries its snapshot", async () => {
  await withRoot(async (rootPath) => {
    await installV1(rootPath);
    let migrated = false;
    const found = await getEffectivePracticeWithPackRoots(rootPath, tools.id, {
      async afterSnapshot() {
        if (migrated) return;
        migrated = true;
        await migratePackLayout(rootPath);
      },
    });
    expect([...(await readFile(join(rootPath, "packs", "p-tools", "current", resources)))]).toEqual(
      prefixed.bytes,
    );
    expect(found?.sources[0]?.packRoot).toBe(join(rootPath, "packs", "tools", "current"));
    expect([...(await readFile(join(found!.sources[0]!.packRoot, resources)))]).toEqual(
      tools.bytes,
    );
  });
});

test("a writer entering during isolation installs in the subsequently committed layout", async () => {
  await withRoot(async (rootPath) => {
    const store = await installV1(rootPath);
    const next = { ...tools, name: "new-pack", id: "test.new" };
    let queued: Promise<InstallResult> | undefined;
    const migrated = await migratePackLayout(rootPath, (step, name) => {
      if (step === "staged" && name === "p-tools") {
        queued = store.install({ rootPath }, candidate(next));
      }
    });
    expect(migrated.migrated).toBe(2);
    const installed = await queued;
    expect(installed?.packRoot).toBe(join(rootPath, "packs", next.name, "current"));
    expect([...(await readFile(join(installed!.packRoot, resources)))]).toEqual(next.bytes);
    await expectMaterials(rootPath, 2);
  });
});

test("preflight refuses unmanaged files, nonempty directories, links and real current files without moving data", async () => {
  await withRoot(async (rootPath) => {
    await installV1(rootPath);
    const before = await readManifest(rootPath);
    const path = join(rootPath, "packs", "tools");
    const current = join(rootPath, "packs", "p-tools", "current");
    await writeFile(path, "user");
    await expect(migratePackLayout(rootPath)).rejects.toThrow(path);
    expect(await readFile(path, "utf8")).toBe("user");
    await unlink(path);
    await mkdir(path);
    await writeFile(join(path, "user"), "keep");
    await expect(migratePackLayout(rootPath)).rejects.toThrow(path);
    expect(await readFile(join(path, "user"), "utf8")).toBe("keep");
    const elsewhere = join(rootPath, "elsewhere");
    await rename(path, elsewhere);
    await symlink(elsewhere, path, process.platform === "win32" ? "junction" : "dir");
    await expect(migratePackLayout(rootPath)).rejects.toThrow(path);
    expect(await readFile(join(elsewhere, "user"), "utf8")).toBe("keep");
    await unlink(path);
    const entry = before.packs.find((pack) => pack.packName === "tools")!;
    const container = join(rootPath, "packs", entry.storageKey);
    const activeDigest = join(container, entry.artifactDigest);
    /* eslint-disable no-await-in-loop -- move and restore each real directory before the next case */
    for (const managed of [container, activeDigest]) {
      const saved = join(rootPath, "kept-container");
      await rename(managed, saved);
      await symlink(saved, managed, process.platform === "win32" ? "junction" : "dir");
      await expect(migratePackLayout(rootPath)).rejects.toThrow(managed);
      await unlink(managed);
      await rename(saved, managed);
    }
    /* eslint-enable no-await-in-loop */
    await unlink(current);
    await writeFile(current, "not derived");
    await expect(migratePackLayout(rootPath)).rejects.toThrow(current);
    expect(await readFile(current, "utf8")).toBe("not derived");
    expect(await listOperationJournals(rootPath)).toEqual([]);
    expect(await readManifest(rootPath)).toEqual(before);
  });
});

test("reindex cannot erase a committed migration when a later publication is blocked", async () => {
  await withRoot(async (rootPath) => {
    const store = await installV1(rootPath);
    const target = join(rootPath, "packs", "tools");
    await expect(
      migratePackLayout(rootPath, async (step, name) => {
        if (step === "published" && name === "p-tools") {
          await mkdir(target);
          await writeFile(join(target, "user"), "preserved");
        }
      }),
    ).rejects.toThrow(target);
    const ids = await listOperationJournals(rootPath);
    expect(ids.length).toBe(1);
    const sql = await databaseState(rootPath);
    await expect(store.reindex({ rootPath })).rejects.toThrow(target);
    expect(await readFile(join(target, "user"), "utf8")).toBe("preserved");
    expect(await databaseState(rootPath)).toEqual(sql);
    expect(await listOperationJournals(rootPath)).toEqual(ids);
    const relocated = join(rootPath, "my-materials");
    await rename(target, relocated);
    expect(await migratePackLayout(rootPath)).toEqual({ layoutVersion: 2, migrated: 0 });
    await expectMaterials(rootPath, 2);
  });
});

test("interrupted rollback does not overwrite a new occupant at an old key", async () => {
  await withRoot(async (rootPath) => {
    const store = await installV1(rootPath);
    const oldKey = join(rootPath, "packs", "p-tools");
    await expect(
      migratePackLayout(rootPath, async (step, name) => {
        if (step === "staged" && name === "tools") {
          await writeFile(oldKey, "new occupant");
          throw new Error("interrupted");
        }
      }),
    ).rejects.toThrow("interrupted");
    const ids = await listOperationJournals(rootPath);
    await expect(store.open({ rootPath })).rejects.toThrow(oldKey);
    expect(await readFile(oldKey, "utf8")).toBe("new occupant");
    expect(await listOperationJournals(rootPath)).toEqual(ids);
    // The first rollback rename already completed; retrying must keep its bytes.
    expect([
      ...(await readFile(join(rootPath, "packs", "p-p-tools", "current", resources))),
    ]).toEqual(prefixed.bytes);
    await rename(oldKey, join(rootPath, "my-occupant"));
    await expectMaterials(rootPath, 1);
    expect(await migratePackLayout(rootPath)).toEqual({ layoutVersion: 2, migrated: 2 });
  });
});

test("a missing migration commit record cannot be replaced by reindex or migrate", async () => {
  await withRoot(async (rootPath) => {
    const store = await installV1(rootPath);
    await expect(
      migratePackLayout(rootPath, (step) => {
        if (step === "committed") throw new Error("interrupted");
      }),
    ).rejects.toThrow("interrupted");
    const ids = await listOperationJournals(rootPath);
    const database = sqlitePath(rootPath);
    const displaced = join(rootPath, "displaced.sqlite");
    await rename(database, displaced);
    await expect(store.reindex({ rootPath })).rejects.toThrow("original SQLite database");
    await expect(migratePackLayout(rootPath)).rejects.toThrow("original SQLite database");
    await expect(lstat(database)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await listOperationJournals(rootPath)).toEqual(ids);
    await rename(displaced, database);
    await expectMaterials(rootPath, 2);
  });
});

test("migration refuses a missing root or a non-Store path without initializing it", async () => {
  await withRoot(async (rootPath) => {
    const missing = join(rootPath, "typo", "store");
    await expect(migratePackLayout(missing)).rejects.toBeInstanceOf(StoreNotFoundError);
    expect(await readdir(rootPath)).toEqual([]);

    await expect(migratePackLayout(rootPath)).rejects.toBeInstanceOf(StoreNotFoundError);
    const other = join(rootPath, "my-file");
    await writeFile(other, "unrelated");
    await expect(migratePackLayout(other)).rejects.toBeInstanceOf(StoreNotFoundError);
    await expect(migratePackLayout(rootPath)).rejects.toBeInstanceOf(StoreNotFoundError);
    expect(await readdir(rootPath)).toEqual(["my-file"]);
    expect(await readFile(other, "utf8")).toBe("unrelated");
  });
});

test("existing empty Stores and unsupported layouts are distinct", async () => {
  await withRoot(async (rootPath) => {
    const store = createLocalStore();
    const unknown = JSON.stringify({ ...createEmptyManifest(), schemaVersion: 41 });
    await writeFile(manifestPath(rootPath), unknown);
    await expect(migratePackLayout(rootPath)).rejects.toThrow("unsupported");
    await expect(store.reindex({ rootPath })).rejects.toThrow("unsupported");
    expect(await readFile(manifestPath(rootPath), "utf8")).toBe(unknown);
    await expect(lstat(sqlitePath(rootPath))).rejects.toMatchObject({ code: "ENOENT" });
    await unlink(manifestPath(rootPath));
    await store.open({ rootPath }); // Initializes SQLite without installing any Packs.
    expect(await migratePackLayout(rootPath)).toEqual({ layoutVersion: 2, migrated: 0 });
    expect((await databaseState(rootPath)).snapshot).toBeUndefined();
    await unlink(sqlitePath(rootPath)); // An empty v1 manifest is sufficient without SQLite.
    await writeManifest(rootPath, { ...createEmptyManifest(), schemaVersion: 1 });
    expect(await migratePackLayout(rootPath)).toEqual({ layoutVersion: 2, migrated: 0 });
    expect(await readManifest(rootPath)).toEqual({ ...createEmptyManifest(), generation: 1 });
    expect((await databaseState(rootPath)).snapshot?.metadata).toMatchObject({
      generation: 1,
      effectiveRevision: 0,
    });
  });
});
