import { expect, test } from "bun:test";
import {
  access,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Pack, UnvalidatedPackInput } from "@lorelum/format";

import {
  createLocalStore,
  defaultStorageRoot,
  PackNotInstalledError,
  PackUpdateSourceChangedError,
  StoreRecoveryRequiredError,
  StoreSnapshotChangedError,
  type StorageRoot,
} from "../index";
import { createPackCandidate, type PackCandidate } from "../model";
import { artifactPath, calculateArtifactDigest } from "../storage/artifacts/artifact-store";
import {
  ensureCurrentPackLocator,
  replaceCurrentPackLocator,
} from "../storage/artifacts/current-locator";
import { readManifest } from "../storage/manifest/manifest-store";
import { openStoreDatabase } from "../storage/sqlite/database";
import { getEffectivePracticeWithPackRoots } from "./open";

/**
 * bun:sqlite releases its Windows file handle asynchronously after close(),
 * so a directory containing store.sqlite may briefly report EBUSY. Retry the
 * cleanup — the production code never deletes a store root it just closed.
 */
async function removeStoreRoot(rootPath: string): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      // eslint-disable-next-line no-await-in-loop -- retries must back off serially
      await rm(rootPath, { recursive: true, force: true });
      return;
    } catch (error) {
      if (attempt === 9) throw error;
      // eslint-disable-next-line no-await-in-loop -- backoff must be sequential
      await Bun.sleep(50);
    }
  }
}

async function withRoot(run: (root: StorageRoot) => Promise<void>): Promise<void> {
  const rootPath = await mkdtemp(join(tmpdir(), "lorelum-store-"));
  try {
    await run({ rootPath });
  } finally {
    await removeStoreRoot(rootPath);
  }
}

type PackMetadata = Pick<Pack, "description" | "applies_to">;

function packInput(
  name: string,
  practices: Record<string, string>,
  metadata: PackMetadata = {},
): UnvalidatedPackInput {
  return {
    pack: { name, version: "1.0.0", ...metadata },
    practices: Object.entries(practices).map(([id, body]) => ({
      id,
      title: id.split(".").pop(),
      stage: "api",
      tech_stack: ["typescript"],
      applies_when: "building anything at all",
      severity: "warn",
      body,
    })),
    decisions: [],
  };
}

function sourcePaths(input: UnvalidatedPackInput): Record<string, string> {
  const paths: Record<string, string> = {};
  for (const practice of input.practices) {
    if (typeof practice === "object" && practice !== null && "id" in practice) {
      const id = String((practice as { id: unknown }).id);
      paths[id] = `practices/${id.replace(/\./g, "/")}.md`;
    }
  }
  return paths;
}

function candidate(
  name: string,
  practices: Record<string, string>,
  metadata: PackMetadata = {},
  resources: readonly { sourcePath: string; bytes: Uint8Array }[] = [],
): PackCandidate {
  const input = packInput(name, practices, metadata);
  return createPackCandidate(input, sourcePaths(input), resources).candidate;
}

const platform = { "platform.api": "Use APIs.\n", "platform.auth": "Authenticate.\n" };
const platformV2 = { "platform.api": "Use APIs with retries.\n" };
const web = { "platform.api": "Use APIs.\n", "web.css": "Use CSS.\n" };

test("default storage root resolves under the home directory", () => {
  const root = defaultStorageRoot();
  expect(root.rootPath).toEndWith(".lorelum");
});

test("fresh store open + install + reopen round-trips state", async () => {
  await withRoot(async (root) => {
    const store = createLocalStore();
    const opened = await store.open(root);
    expect(opened.generation).toBe(0);
    expect(opened.packs).toEqual([]);
    expect(opened.effectivePractices).toEqual([]);

    const installed = await store.install(root, candidate("platform", platform));
    expect(installed.generation).toBe(1);
    expect(installed.effectiveRevision).toBe(1);
    expect(installed.delta.added).toEqual(["platform.api", "platform.auth"]);
    expect(installed.cleanupPending).toBe(false);
    expect(installed.packRoot).toBe(join(root.rootPath, "packs", "platform", "current"));
    await expect(access(installed.packRoot)).resolves.toBeNull();

    const reopened = await store.open(root);
    expect(reopened.generation).toBe(1);
    expect(reopened.packs).toEqual([
      {
        name: "platform",
        version: "1.0.0",
        packRoot: join(root.rootPath, "packs", "platform", "current"),
      },
    ]);
    expect(reopened.effectivePractices.map((p) => p.practiceId)).toEqual([
      "platform.api",
      "platform.auth",
    ]);
    expect(await store.readEffectivePractices(root)).toHaveLength(2);
  });
});

test("open exposes verified installed Pack locators in manifest order", async () => {
  await withRoot(async (root) => {
    const store = createLocalStore();
    await store.install(root, candidate("platform", platform));
    await store.install(root, candidate("web", web));

    const opened = await store.open(root);
    expect(opened.packs).toEqual([
      {
        name: "platform",
        version: "1.0.0",
        packRoot: join(root.rootPath, "packs", "platform", "current"),
      },
      { name: "web", version: "1.0.0", packRoot: join(root.rootPath, "packs", "web", "current") },
    ]);
  });
});

test("readInstalledPackDetails returns verified Pack metadata without widening open summaries", async () => {
  await withRoot(async (root) => {
    const store = createLocalStore();
    await store.install(
      root,
      candidate("platform", platform, {
        description: "Platform engineering guidance.",
        applies_to: ["typescript", "bun"],
      }),
    );
    await store.install(root, candidate("web", web));

    const details = await store.readInstalledPackDetails(root);
    expect(details).toEqual({
      generation: 2,
      effectiveRevision: 2,
      packs: [
        {
          name: "platform",
          version: "1.0.0",
          packRoot: join(root.rootPath, "packs", "platform", "current"),
          description: "Platform engineering guidance.",
          applies_to: ["typescript", "bun"],
        },
        {
          name: "web",
          version: "1.0.0",
          packRoot: join(root.rootPath, "packs", "web", "current"),
        },
      ],
    });

    expect((await store.open(root)).packs).toEqual([
      {
        name: "platform",
        version: "1.0.0",
        packRoot: join(root.rootPath, "packs", "platform", "current"),
      },
      { name: "web", version: "1.0.0", packRoot: join(root.rootPath, "packs", "web", "current") },
    ]);
  });
});

test("first install creates a missing storage root before acquiring its lock", async () => {
  const parent = await mkdtemp(join(tmpdir(), "lorelum-store-parent-"));
  const root = { rootPath: join(parent, "missing-store") };
  try {
    const installed = await createLocalStore().install(root, candidate("platform", platform));
    expect(installed.generation).toBe(1);
    expect(await readManifest(root.rootPath)).toMatchObject({ schemaVersion: 2, generation: 1 });
  } finally {
    await removeStoreRoot(parent);
  }
});

test("only explicit verified same-content upgrades correct the source; no revision work is done", async () => {
  await withRoot(async (root) => {
    const store = createLocalStore();
    const pack = candidate("platform", platform);
    const source = {
      kind: "remote",
      locator: "ssh://deploy@registry.example:2222/team/repo",
    } as const;
    const first = await store.install(root, pack);
    const old = await readManifest(root.rootPath);
    expect(await store.install(root, pack, [], { source })).toMatchObject({
      generation: 1,
      idempotent: true,
    });
    expect(await store.upgrade(root, pack, [], { source, selectedFrom: null })).toMatchObject({
      generation: 1,
      idempotent: true,
    });
    expect(await readManifest(root.rootPath)).toEqual(old);

    const corrected = await store.upgrade(root, pack, [], { source, mode: "explicit" });
    expect(corrected).toMatchObject({
      idempotent: false,
      generation: 2,
      effectiveRevision: first.effectiveRevision,
      packRoot: first.packRoot,
      artifactDigest: first.artifactDigest,
      delta: { added: [], changed: [], invalidated: [] },
    });
    const target = await readManifest(root.rootPath);
    expect(target.packs).toEqual([{ ...old.packs[0]!, updateSource: source }]);
    expect(await store.upgrade(root, pack, [], { source, mode: "explicit" })).toMatchObject({
      generation: 2,
      idempotent: true,
    });
    expect(await store.readInstalledPackVersions(root)).toEqual([
      { name: "platform", version: "1.0.0", updateSource: source },
    ]);
    expect((await store.readInstalledPackDetails(root)).packs[0]?.updateSource).toEqual(source);
    expect((await store.open(root)).packs[0]).not.toHaveProperty("updateSource");
    // Internal callers without an update source do not erase the committed preference.
    await store.upgrade(root, candidate("platform", platformV2));
    expect((await readManifest(root.rootPath)).packs[0]?.updateSource).toEqual(source);
  });
});

test.each(["source-only", "replacement"])(
  "an interrupted %s upgrade rolls back atomically without corrupting committed state",
  async (operation) => {
    await withRoot(async (root) => {
      const store = createLocalStore();
      const oldSource = { kind: "local-registry", alias: "team" } as const;
      const installed = await store.install(root, candidate("platform", platform), [], {
        source: oldSource,
      });
      const old = await readManifest(root.rootPath);
      const database = await openStoreDatabase(root.rootPath);
      try {
        database.exec(
          "CREATE TRIGGER interrupt_metadata BEFORE INSERT ON local_store_metadata " +
            "BEGIN SELECT RAISE(ABORT, 'interrupted'); END",
        );
        const nextPack = candidate("platform", operation === "source-only" ? platform : platformV2);
        await expect(
          store.upgrade(root, nextPack, [], { source: { kind: "directory" }, mode: "explicit" }),
        ).rejects.toThrow();
      } finally {
        database.close(true);
      }
      expect((await store.readInstalledPackVersions(root))[0]?.updateSource).toEqual(oldSource);
      expect(await readManifest(root.rootPath)).toEqual(old);
      expect((await store.open(root)).packs[0]?.packRoot).toBe(installed.packRoot);
    });
  },
);

test("commit-time eligibility uses the current Pack, before any staging", async () => {
  await withRoot(async (root) => {
    const store = createLocalStore();
    const oldSource = { kind: "remote", locator: "official" } as const;
    const local = { kind: "local-registry", alias: "team" } as const;
    const pack = candidate("platform", platform);
    await store.install(root, pack, [], { source: oldSource });
    const [observed] = await store.readInstalledPackVersions(root);
    const input = packInput("platform", platform);
    const namedVersion = (version: string) =>
      createPackCandidate({ ...input, pack: { name: "platform", version } }, sourcePaths(input))
        .candidate;
    await store.upgrade(root, namedVersion("2.0.0"), [], { source: local });

    // A failed attempt to stage is observable, unlike an assertion about an empty staging folder.
    const staging = join(root.rootPath, "staging");
    await rm(staging, { recursive: true });
    await writeFile(staging, "no staging allowed");
    const options = {
      source: oldSource,
      selectedFrom: observed!.updateSource ?? null,
      mode: "higher-only",
    } as const;
    expect(await store.upgrade(root, pack, [], options)).toEqual({
      status: "unchanged",
      version: "2.0.0",
    });
    await expect(store.upgrade(root, namedVersion("3.0.0"), [], options)).rejects.toBeInstanceOf(
      PackUpdateSourceChangedError,
    );
    await expect(
      store.upgrade(root, pack, [], { source: oldSource, selectedFrom: oldSource }),
    ).rejects.toBeInstanceOf(PackUpdateSourceChangedError);
    expect((await store.readInstalledPackVersions(root))[0]?.updateSource).toEqual(local);
    await store.uninstall(root, "platform");
    await expect(store.upgrade(root, pack, [], options)).rejects.toBeInstanceOf(
      PackNotInstalledError,
    );
    expect(await store.readInstalledPackVersions(root)).toEqual([]);
  });
});

test("install is idempotent for the same artifact digest", async () => {
  await withRoot(async (root) => {
    const store = createLocalStore();
    const first = await store.install(root, candidate("platform", platform));
    await unlink(first.packRoot);
    const again = await store.install(root, candidate("platform", platform));
    expect(again.idempotent).toBe(true);
    expect(again.generation).toBe(1); // no state change
    expect(again.effectiveRevision).toBe(1);
    expect(again.packRoot).toBe(first.packRoot);
    await expect(access(again.packRoot)).resolves.toBeNull();
  });
});

test("snapshot fence runs only when the expected Store identity is still current", async () => {
  await withRoot(async (root) => {
    const store = createLocalStore();
    await store.install(root, candidate("platform", platform));
    const expected = await store.readSnapshotIdentity(root);
    let publications = 0;
    await store.withSnapshotFence(root, expected, async () => {
      publications++;
    });
    await store.install(root, candidate("extra", { "extra.api": "Use an extra API.\n" }));
    await expect(
      store.withSnapshotFence(root, expected, async () => {
        publications++;
      }),
    ).rejects.toBeInstanceOf(StoreSnapshotChangedError);
    expect(publications).toBe(1);
  });
});

test("install with a different digest requires upgrade", async () => {
  await withRoot(async (root) => {
    const store = createLocalStore();
    await store.install(root, candidate("platform", platform));
    await expect(store.install(root, candidate("platform", platformV2))).rejects.toThrow(
      "use upgrade",
    );
  });
});

test("upgrade replaces sources and removes old ones", async () => {
  await withRoot(async (root) => {
    const store = createLocalStore();
    const first = await store.install(root, candidate("platform", platform));
    // platformV2 drops platform.auth and changes platform.api.
    const upgraded = await store.upgrade(root, candidate("platform", platformV2));
    expect(upgraded.delta.changed).toEqual(["platform.api"]);
    expect(upgraded.delta.invalidated).toEqual(["platform.auth"]);
    expect(upgraded.generation).toBe(first.generation + 1);
    expect(upgraded.effectiveRevision).toBe(first.effectiveRevision + 1);

    const practices = await store.readEffectivePractices(root);
    expect(practices.map((p) => p.practiceId)).toEqual(["platform.api"]);
    expect(practices[0]?.practice.body).toBe("Use APIs with retries.\n");
  });
});

test("resource-only upgrade keeps layout v2 and revision", async () => {
  await withRoot(async (root) => {
    const store = createLocalStore();
    const practices = {
      "platform.api":
        "Read [the compatibility matrix](resource:references/api-compatibility.md).\n",
    };
    const first = await store.install(
      root,
      candidate("platform", practices, {}, [
        {
          sourcePath: "references/api-compatibility.md",
          bytes: new TextEncoder().encode("v1 compatibility\n"),
        },
      ]),
    );
    const upgraded = await store.upgrade(
      root,
      candidate("platform", practices, {}, [
        {
          sourcePath: "references/api-compatibility.md",
          bytes: new TextEncoder().encode("v2 compatibility\n"),
        },
      ]),
    );

    expect(upgraded.artifactDigest).not.toBe(first.artifactDigest);
    expect(first.packRoot).toBe(join(root.rootPath, "packs", "platform", "current"));
    expect(upgraded.packRoot).toBe(first.packRoot);
    expect(upgraded.generation).toBe(first.generation + 1);
    expect(upgraded.effectiveRevision).toBe(first.effectiveRevision);
    expect(upgraded.delta).toEqual({ added: [], changed: [], invalidated: [] });
    expect((await store.readEffectivePractices(root))[0]?.practice.body).toBe(
      practices["platform.api"],
    );

    const resourcePath = join(upgraded.packRoot, "references", "api-compatibility.md");
    expect(await readFile(resourcePath, "utf8")).toBe("v2 compatibility\n");
    expect((await store.readInstalledPackDetails(root)).packs[0]?.packRoot).toBe(first.packRoot);
    await unlink(first.packRoot);
    const located = await store.getEffectivePracticeWithPackRoots(root, "platform.api");
    expect(located?.sources[0]?.packRoot).toBe(first.packRoot);
    expect(await readFile(resourcePath, "utf8")).toBe("v2 compatibility\n");
    await store.uninstall(root, "platform");
    await expect(access(first.packRoot)).rejects.toThrow();
    expect((await readManifest(root.rootPath)).schemaVersion).toBe(2);
  });
});

test("locator reads repair an old Store that lacks current without changing its tuple", async () => {
  await withRoot(async (root) => {
    const store = createLocalStore();
    const installed = await store.install(root, candidate("platform", platform));
    await unlink(installed.packRoot);

    const recovered = await store.open(root);
    expect(recovered.generation).toBe(installed.generation);
    expect(recovered.effectiveRevision).toBe(installed.effectiveRevision);
    expect(recovered.packs[0]?.packRoot).toBe(installed.packRoot);
    await expect(access(installed.packRoot)).resolves.toBeNull();
  });
});

test("locator repair never removes an unknown current directory", async () => {
  await withRoot(async (root) => {
    const store = createLocalStore();
    const installed = await store.install(root, candidate("platform", platform));
    await unlink(installed.packRoot);
    await mkdir(installed.packRoot);
    const marker = join(installed.packRoot, "keep.txt");
    await writeFile(marker, "do not remove\n", "utf8");

    await expect(store.open(root)).rejects.toBeInstanceOf(StoreRecoveryRequiredError);
    expect(await readFile(marker, "utf8")).toBe("do not remove\n");
  });
});

test("ordinary mutations neither sweep an unrelated current nor claim its name", async () => {
  await withRoot(async (root) => {
    const occupied = join(root.rootPath, "packs", "p-tools");
    const outside = join(root.rootPath, "user-files");
    await mkdir(occupied, { recursive: true });
    await mkdir(outside);
    await writeFile(join(outside, "keep"), "mine");
    await symlink(
      outside,
      join(occupied, "current"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const store = createLocalStore();
    await store.install(root, candidate("platform", platform));
    await store.uninstall(root, "platform");
    await expect(store.install(root, candidate("p-tools", web))).rejects.toThrow("occupied");
    expect(await readFile(join(occupied, "current", "keep"), "utf8")).toBe("mine");
  });
});

test("changing a Practice resource target follows existing content-digest revision behavior", async () => {
  await withRoot(async (root) => {
    const store = createLocalStore();
    const resources = [
      { sourcePath: "references/api-v1.md", bytes: new TextEncoder().encode("v1\n") },
      { sourcePath: "references/api-v2.md", bytes: new TextEncoder().encode("v2\n") },
    ];
    const first = await store.install(
      root,
      candidate(
        "platform",
        { "platform.api": "Read [v1](resource:references/api-v1.md).\n" },
        {},
        resources,
      ),
    );
    const firstDigest = (await store.readEffectivePractices(root))[0]?.contentDigest;
    const upgraded = await store.upgrade(
      root,
      candidate(
        "platform",
        { "platform.api": "Read [v2](resource:references/api-v2.md).\n" },
        {},
        resources,
      ),
    );

    expect(upgraded.generation).toBe(first.generation + 1);
    expect(upgraded.effectiveRevision).toBe(first.effectiveRevision + 1);
    expect(upgraded.delta).toEqual({ added: [], changed: ["platform.api"], invalidated: [] });
    expect((await store.readEffectivePractices(root))[0]?.contentDigest).not.toBe(firstDigest);
  });
});

test("revision change snapshots retain only changed canonical Practices", async () => {
  await withRoot(async (root) => {
    const store = createLocalStore();
    const first = await store.install(root, candidate("platform", platform));
    await store.upgrade(root, candidate("platform", platformV2));

    const changes = await store.readEffectivePracticeChanges(root, first.effectiveRevision);
    expect(changes?.deltas).toEqual([
      {
        revision: first.effectiveRevision + 1,
        delta: { added: [], changed: ["platform.api"], invalidated: ["platform.auth"] },
      },
    ]);
    expect(changes?.currentPractices.map((practice) => practice.practiceId)).toEqual([
      "platform.api",
    ]);
    expect(changes?.currentPractices[0]?.practice.body).toBe("Use APIs with retries.\n");
  });
});

test("upgrade conflicting with another active pack's practice is rejected", async () => {
  await withRoot(async (root) => {
    const store = createLocalStore();
    await store.install(root, candidate("platform", platform));
    // web provides platform.api with identical content → mergeable.
    await store.install(root, candidate("web", web));
    // platformV2 changes platform.api; web still provides the old content.
    await expect(store.upgrade(root, candidate("platform", platformV2))).rejects.toThrow(
      "conflicts with active pack",
    );
  });
});

test("same practice id + different digest is rejected on install", async () => {
  await withRoot(async (root) => {
    const store = createLocalStore();
    await store.install(root, candidate("platform", platform));
    const conflicting = candidate("other", { "platform.api": "Different content.\n" });
    await expect(store.install(root, conflicting)).rejects.toThrow("conflicts with active pack");
  });
});

test("a source-only addition does not advance effectiveRevision (定稿 §9 #6)", async () => {
  await withRoot(async (root) => {
    const store = createLocalStore();
    const first = await store.install(root, candidate("platform", platform));
    // web re-provides platform.api with byte-identical content and nothing
    // else: only the source set changes, the Effective Practice set does not.
    const merged = await store.install(root, candidate("web", { "platform.api": "Use APIs.\n" }));
    expect(merged.delta).toEqual({
      added: [],
      changed: [],
      invalidated: [],
    });
    expect(merged.effectiveRevision).toBe(first.effectiveRevision);
    expect(merged.generation).toBe(first.generation + 1); // manifest still changes

    // A later unrelated effective change advances the Store revision without
    // rewriting this source-only Practice's last-content revision.
    await store.install(root, candidate("extra", { "extra.api": "Use extras.\n" }));
    const database = await openStoreDatabase(root.rootPath);
    try {
      expect(
        database
          .query("SELECT effective_revision FROM effective_practices WHERE practice_id = ?")
          .get("platform.api"),
      ).toEqual({ effective_revision: first.effectiveRevision });
    } finally {
      database.close(true);
    }

    const practices = await store.readEffectivePractices(root);
    const api = practices.find((p) => p.practiceId === "platform.api");
    expect(api?.sources.map((s) => s.packName).sort()).toEqual(["platform", "web"]);

    const sourceOnlyRemoval = await store.uninstall(root, "web");
    expect(sourceOnlyRemoval.effectiveRevision).toBe(first.effectiveRevision + 1);
    const changes = await store.readEffectivePracticeChanges(root, first.effectiveRevision);
    expect(changes?.deltas).toEqual([
      {
        revision: first.effectiveRevision + 1,
        delta: { added: ["extra.api"], changed: [], invalidated: [] },
      },
    ]);
  });
});

test("uninstall keeps a practice still provided by another pack", async () => {
  await withRoot(async (root) => {
    const store = createLocalStore();
    await store.install(root, candidate("platform", platform));
    await store.install(root, candidate("web", web));
    const removed = await store.uninstall(root, "platform");
    expect(removed.delta.invalidated).toEqual(["platform.auth"]);
    expect(removed.delta.added).toEqual([]);

    const practices = await store.readEffectivePractices(root);
    expect(practices.map((p) => p.practiceId)).toEqual(["platform.api", "web.css"]);
    expect(practices[0]?.sources.map((s) => s.packName)).toEqual(["web"]);
  });
});

test("uninstall of the last source deletes the Effective Practice", async () => {
  await withRoot(async (root) => {
    const store = createLocalStore();
    const installed = await store.install(root, candidate("platform", platform));
    const removed = await store.uninstall(root, "platform");
    expect(removed.delta.invalidated).toEqual(["platform.api", "platform.auth"]);
    expect(await store.readEffectivePractices(root)).toEqual([]);
    await expect(access(installed.packRoot)).rejects.toThrow();
  });
});

test("uninstall of a missing pack throws PackNotInstalledError", async () => {
  await withRoot(async (root) => {
    const store = createLocalStore();
    await store.install(root, candidate("platform", platform));
    await expect(store.uninstall(root, "missing")).rejects.toThrow("not installed");
  });
});

test("format validation failure leaves no state behind", async () => {
  await withRoot(async (root) => {
    const store = createLocalStore();
    const input = packInput("bad", { "bad.id": "x" });
    (input.practices[0] as { id: string }).id = "no-dots";
    await expect(
      Promise.resolve().then(() => createPackCandidate(input, sourcePaths(input))),
    ).rejects.toThrow("format validation");
    const opened = await store.open(root);
    expect(opened.effectivePractices).toEqual([]);
  });
});

test("install seals decisions into the snapshot and reindex preserves them (N2)", async () => {
  await withRoot(async (root) => {
    const input = packInput("platform", platform);
    input.decisions = [
      {
        id: "state.client-vs-server",
        question: "How much client state?",
        branches: [
          {
            when: "heavy client state",
            recommend: ["platform.api"],
            reason: "Redux scales",
          },
        ],
      },
    ];
    const cand = createPackCandidate(input, sourcePaths(input)).candidate;
    expect(cand.decisions).toHaveLength(1);

    const store = createLocalStore();
    await store.install(root, cand);

    // The rebuilt snapshot carries decisions.yaml and the sealed projection
    // records them, so a later reindex re-derives the same decision graph.
    const manifest = await readManifest(root.rootPath);
    const entry = manifest.packs[0]!;
    const artifactDir = artifactPath(root.rootPath, entry.storageKey, entry.artifactDigest);
    expect(await readFile(join(artifactDir, "decisions.yaml"), "utf8")).toContain(
      "state.client-vs-server",
    );

    const reindexed = await store.reindex(root);
    expect(reindexed.effectiveRevision).toBeGreaterThan(0);
    const reopened = await store.open(root);
    expect(reopened.effectivePractices).toHaveLength(2);
    expect(await readFile(join(artifactDir, "decisions.yaml"), "utf8")).toContain(
      "state.client-vs-server",
    );
  });
});

test("install replaces a corrupt artifact only after uninstall made it unreferenced", async () => {
  await withRoot(async (root) => {
    const store = createLocalStore();
    const cand = candidate("platform", platform);
    await store.install(root, cand);
    const entry = (await readManifest(root.rootPath)).packs[0]!;
    await store.uninstall(root, "platform");

    const target = artifactPath(root.rootPath, entry.storageKey, entry.artifactDigest);
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "corrupt.txt"), "not the sealed snapshot", "utf8");

    await expect(store.install(root, cand)).resolves.toMatchObject({ idempotent: false });
    expect(await calculateArtifactDigest(target)).toBe(entry.artifactDigest);
  });
});

test("install refuses to overwrite the backup manifest when store.sqlite is missing", async () => {
  await withRoot(async (root) => {
    const store = createLocalStore();
    await store.install(root, candidate("platform", platform));
    const backupBefore = await readManifest(root.rootPath);
    await rm(join(root.rootPath, "store.sqlite"), { force: true });

    await expect(store.install(root, candidate("web", web))).rejects.toBeInstanceOf(
      StoreRecoveryRequiredError,
    );
    expect(await readManifest(root.rootPath)).toEqual(backupBefore);
  });
});

test("reindex does not delete store.sqlite when its schema version is newer than supported", async () => {
  await withRoot(async (root) => {
    const store = createLocalStore();
    await store.install(root, candidate("platform", platform));
    const db = await openStoreDatabase(root.rootPath);
    try {
      db.exec("PRAGMA user_version = 99");
    } finally {
      db.close(true);
    }

    await expect(store.reindex(root)).rejects.toBeInstanceOf(StoreRecoveryRequiredError);
    await expect(access(join(root.rootPath, "store.sqlite"))).resolves.toBeNull();
  });
});

test("read repairs current forward to the SQLite-committed version after an interrupted upgrade", async () => {
  await withRoot(async (root) => {
    const store = createLocalStore();
    const first = await store.install(
      root,
      candidate("platform", { "platform.api": "Read [v1](resource:references/note.md).\n" }, {}, [
        { sourcePath: "references/note.md", bytes: new TextEncoder().encode("v1\n") },
      ]),
    );
    const v1Dir = artifactPath(root.rootPath, "platform", first.artifactDigest);
    const savedV1 = join(root.rootPath, "saved-v1");
    await cp(v1Dir, savedV1, { recursive: true });

    const second = await store.upgrade(
      root,
      candidate("platform", { "platform.api": "Read [v2](resource:references/note.md).\n" }, {}, [
        { sourcePath: "references/note.md", bytes: new TextEncoder().encode("v2\n") },
      ]),
    );
    // Simulate a crash right after SQLite committed v2 and before current switched from v1 to v2:
    // both v1 and v2 directories exist on disk, and current still points at v1.
    await cp(savedV1, v1Dir, { recursive: true });
    await replaceCurrentPackLocator(root.rootPath, {
      storageKey: "platform",
      artifactDigest: first.artifactDigest,
    });
    expect(await readFile(join(first.packRoot, "references", "note.md"), "utf8")).toBe("v1\n");

    const status = await ensureCurrentPackLocator(root.rootPath, {
      storageKey: "platform",
      artifactDigest: second.artifactDigest,
    });
    expect(status).toBe("ok");
    expect(await readFile(join(second.packRoot, "references", "note.md"), "utf8")).toBe("v2\n");

    // Re-point to v1 and verify full read path (`getEffectivePracticeWithPackRoots`) also repairs it.
    await replaceCurrentPackLocator(root.rootPath, {
      storageKey: "platform",
      artifactDigest: first.artifactDigest,
    });
    const located = await store.getEffectivePracticeWithPackRoots(root, "platform.api");
    expect(located?.effectivePractice.practice.body).toContain("v2");
    expect(
      await readFile(join(located!.sources[0]!.packRoot, "references", "note.md"), "utf8"),
    ).toBe("v2\n");
  });
});

test("stale reader never rolls current back to an older artifact during a concurrent upgrade", async () => {
  await withRoot(async (root) => {
    const store = createLocalStore();
    const first = await store.install(
      root,
      candidate("platform", { "platform.api": "Read [v1](resource:references/note.md).\n" }, {}, [
        { sourcePath: "references/note.md", bytes: new TextEncoder().encode("v1\n") },
      ]),
    );
    const v1Dir = artifactPath(root.rootPath, "platform", first.artifactDigest);
    const savedV1 = join(root.rootPath, "saved-v1");
    await cp(v1Dir, savedV1, { recursive: true });

    let upgradedOnce = false;
    const located = await getEffectivePracticeWithPackRoots(root.rootPath, "platform.api", {
      afterSnapshot: async () => {
        if (upgradedOnce) return;
        upgradedOnce = true;
        await store.upgrade(
          root,
          candidate(
            "platform",
            { "platform.api": "Read [v2](resource:references/note.md).\n" },
            {},
            [{ sourcePath: "references/note.md", bytes: new TextEncoder().encode("v2\n") }],
          ),
        );
        // Keep the old artifact directory on disk too, simulating the window before old artifact cleanup.
        await cp(savedV1, v1Dir, { recursive: true });
      },
    });

    expect(located?.effectivePractice.practice.body).toContain("v2");
    expect(await readFile(join(first.packRoot, "references", "note.md"), "utf8")).toBe("v2\n");
  });
});
