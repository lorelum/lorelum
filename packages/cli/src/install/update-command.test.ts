import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  addRegistryCatalogSource,
  readRegistryCatalog,
  removeRegistryCatalogSource,
  resolveLorelumPaths,
  setRegistryCatalogDefault,
} from "@lorelum/config";
import {
  createLocalStore,
  decodePackDirectory,
  type PackUpdateSource,
  type StorageRoot,
} from "@lorelum/engine";
import { run } from "../main.js";
import { validateJsonSchema } from "../output/protocol-schema.test-helper.js";
import { Logger } from "../runtime/logger.js";
import { createDescriptorRepository, gitRunnerMappingLocators } from "./git-test-support.js";
import type { InstallCommandServices } from "./install-command.js";
import { loadRegistry, resolveRegistryRepository } from "./load-registry.js";
import { loadLocalRegistry } from "./local-registry.js";
import {
  materializeLocalRegistryRelease,
  materializeRegistryRelease,
} from "./materialize-source.js";
import { createOutdatedCommand } from "./outdated-command.js";
import { selectRegistry } from "./registry-selection.js";
import { createUpdateCommand } from "./update-command.js";

const names = ["first", "middle", "third"];
const versions = ["1.0.0", "2.0.0", "3.0.0-beta.1"];

async function fixture(brokenRelease = false) {
  const files: Record<string, string> = {};
  const packs = [...names, "con"].map((name) => ({
    name,
    releases: versions.map((version) => {
      const path = `releases/${name}/${version}`;
      if (name !== "con") {
        files[`${path}/pack.yaml`] =
          `name: ${name}\nversion: ${version}\ndescription: Update tests.\n`;
        files[`${path}/practices/report.md`] =
          `---\nid: ${name}.testing.report\ntitle: Report\nstage: testing\ntech_stack: [typescript]\napplies_when: checking updates\nseverity: info\n---\nReport ${version}.\n`;
      }
      return {
        version,
        ref: brokenRelease && name === "middle" && version === "2.0.0" ? "missing-release" : "main",
        path,
      };
    }),
  }));
  const repository = await createDescriptorRepository(
    JSON.stringify({ schema_version: 1, name: "teams", packs }),
    files,
  );
  const directory = await realpath(dirname(repository.path));
  const home = join(directory, "home");
  const root = { rootPath: join(directory, "store") };
  const catalogOptions = { homeDirectory: home };
  await mkdir(home);
  await mkdir(root.rootPath);
  const manifest = join(root.rootPath, "installed-packs.json");
  await addRegistryCatalogSource(
    "team",
    { kind: "local-git", worktree: await realpath(repository.path) },
    catalogOptions,
  );
  await setRegistryCatalogDefault("team", catalogOptions);
  const store = createLocalStore();
  const fetched: string[] = [];
  let descriptors = 0;
  let selections = 0;
  const services: InstallCommandServices = {
    store,
    storageRoot: root,
    selectRegistry: (selector) => {
      selections++;
      return selectRegistry(selector, () => readRegistryCatalog(catalogOptions));
    },
    async loadLocalRegistry(path) {
      descriptors++;
      return loadLocalRegistry(path);
    },
    async materializeLocalRelease(release, worktree) {
      fetched.push(release.path);
      return materializeLocalRegistryRelease(release, worktree);
    },
    async loadRegistry() {
      throw new Error("unexpected remote Registry");
    },
    async createIndexRuntimeClient() {
      throw new Error("updates must not start an index");
    },
  };
  const pack = (name: string, version: string) => join(repository.path, "releases", name, version);
  async function seed(name: string, version = "1.0.0", source?: PackUpdateSource) {
    const decoded = await decodePackDirectory(pack(name, version));
    return store.install(root, decoded.candidate, decoded.diagnostics, source && { source });
  }
  async function invoke(
    args: string[],
    overrides: Partial<InstallCommandServices> = {},
    json = true,
  ) {
    let text = "";
    const writer = {
      write(line: string) {
        text += line;
      },
    };
    const deps = { ...services, ...overrides };
    const registry = [createUpdateCommand(deps), createOutdatedCommand(deps)];
    const code = await run([...(json ? ["--json"] : []), "pack", ...args], {
      registry,
      stdout: writer,
      stderr: writer,
      runtime: { logger: new Logger(writer) },
    });
    const envelope = json ? JSON.parse(text) : undefined;
    if (envelope?.ok)
      expect(
        validateJsonSchema(
          envelope.data,
          registry.find((command) => command.name === envelope.command)!.resultSchema,
        ),
      ).toEqual([]);
    return { code, text, envelope, data: envelope?.data };
  }
  return {
    root,
    home,
    manifest,
    catalogOptions,
    repository,
    seed,
    pack,
    invoke,
    store,
    fetched,
    get descriptors() {
      return descriptors;
    },
    get selections() {
      return selections;
    },
    close: () => rm(directory, { recursive: true, force: true }),
  };
}

test("an empty Store and invalid batch invocations never select a Registry or fetch a release", async () => {
  const f = await fixture();
  try {
    for (const cmd of ["outdated", "update"]) {
      // eslint-disable-next-line no-await-in-loop -- exercise both independent invocations.
      expect(await f.invoke([cmd])).toMatchObject({ code: 0, data: { items: [] } });
    }
    for (const args of [
      ["update", "first", "first@2.0.0"],
      ["outdated", "first@2.0.0"],
      ["update", "--registry", "team"],
      ["outdated", "--registry", "team"],
      ["update", "-i"],
      ["update", "-i", "first"],
      ["update", "-i", "--registry", "team"],
      ["update", "-i", "--path", "."],
    ]) {
      // eslint-disable-next-line no-await-in-loop -- one envelope per invocation.
      expect(await f.invoke(args)).toMatchObject({
        code: 2,
        envelope: { ok: false, error: { code: "usage.invalid" } },
      });
    }
    expect(f.selections).toBe(0);
    expect(f.descriptors).toBe(0);
    expect(f.fetched).toEqual([]);
    await writeFile(f.manifest, "invalid manifest");
    expect(await f.invoke(["update"])).toMatchObject({
      code: 2,
      envelope: { ok: false, error: { code: "store.recovery-required" } },
    });
    expect(f.selections).toBe(0);
  } finally {
    await f.close();
  }
});

test("checks descriptors only; continues after a real missing Git release and keeps the old Pack", async () => {
  const f = await fixture(true);
  try {
    for (const name of names) {
      // eslint-disable-next-line no-await-in-loop -- serialize Store writes.
      await f.seed(name);
    }
    const before = await readFile(f.manifest, "utf8");
    const check = await f.invoke(["outdated"]);
    expect(check.code).toBe(0);
    expect(check.data.items).toEqual(
      names.map((name) => ({
        name,
        installedVersion: "1.0.0",
        latestVersion: "2.0.0",
        source: "team (default)",
        status: "available",
      })),
    );
    expect(f.descriptors).toBe(1);
    expect(f.fetched).toEqual([]);
    expect(await readFile(f.manifest, "utf8")).toBe(before);
    const update = await f.invoke(["update"]);
    expect(update.code).toBe(1);
    expect(update.data.items).toMatchObject([
      { name: "first", status: "updated", version: "2.0.0" },
      {
        name: "middle",
        status: "failed",
        previousVersion: "1.0.0",
        error: { code: "source.unavailable" },
      },
      { name: "third", status: "updated", version: "2.0.0" },
    ]);
    expect(f.descriptors).toBe(2);
    expect(update.text).not.toContain(f.repository.path);
    const stored = JSON.parse(await readFile(f.manifest, "utf8"));
    expect(stored.schemaVersion).toBe(2);
    expect(stored.packs[0]).toMatchObject({
      packName: "first",
      storageKey: "first",
      updateSource: { kind: "local-registry", alias: "team" },
    });
    expect(stored.packs[1]).not.toHaveProperty("updateSource");
    const currentMetadata = async (key: string) =>
      Bun.YAML.parse(
        await readFile(join(f.root.rootPath, "packs", key, "current", "pack.yaml"), "utf8"),
      );
    expect(await currentMetadata("third")).toMatchObject({ name: "third", version: "2.0.0" });
    expect(await currentMetadata("middle")).toMatchObject({ name: "middle", version: "1.0.0" });
    f.fetched.length = 0;
    const text = await f.invoke(["update", "third", "middle", "first"], {}, false);
    expect(text.code).toBe(1);
    expect(text.text).toMatch(
      /Unchanged +third[\s\S]*Failed +middle[\s\S]*source.unavailable[\s\S]*Unchanged +first/,
    );
    expect(f.fetched).toEqual(["releases/middle/2.0.0"]);
  } finally {
    await f.close();
  }
});

test("raw target count selects the result shape; exact targets may downgrade and never pin", async () => {
  const f = await fixture();
  try {
    await f.seed("first", "3.0.0-beta.1");
    await f.seed("third");
    expect(
      (await f.invoke(["update", "first", "first", "--registry", "team"])).data.items,
    ).toMatchObject([{ name: "first", status: "unchanged", version: "3.0.0-beta.1" }]);
    expect(f.fetched).toEqual([]);
    expect((await f.store.readInstalledPackVersions(f.root))[0]).not.toHaveProperty("updateSource");
    expect((await f.invoke(["update", "first"])).data.pack.version).toBe("2.0.0");
    expect(
      (await f.invoke(["update", "third@3.0.0-beta.1", "first@1.0.0"])).data.items,
    ).toMatchObject([
      { name: "third", version: "3.0.0-beta.1" },
      { name: "first", version: "1.0.0" },
    ]);
    expect((await f.invoke(["outdated", "third", "absent", "first"])).data.items).toMatchObject([
      { name: "third", status: "current" },
      { name: "absent", status: "failed", error: { code: "pack.not-installed" } },
      { name: "first", status: "available" },
    ]);
    expect((await f.invoke(["update", "first"])).data.pack.version).toBe("2.0.0");
  } finally {
    await f.close();
  }
});

test("an unusable saved source affects only that Pack's implicit update", async () => {
  const f = await fixture();
  try {
    const original = await f.seed("first");
    await f.seed("middle");
    const manifest = JSON.parse(await readFile(f.manifest, "utf8"));
    const saved = { kind: "remote", locator: "https://git.example/packs?token=do-not-echo" };
    manifest.packs[0].updateSource = saved;
    const before = JSON.stringify(manifest);
    await writeFile(f.manifest, before);
    const db = new Database(join(f.root.rootPath, "store.sqlite"));
    db.query("UPDATE active_packs SET update_source_json = ? WHERE pack_name = ?").run(
      JSON.stringify(saved),
      "first",
    );
    db.close();

    const details = await f.store.readInstalledPackDetails(f.root);
    expect(details.packs[0]?.updateSource).toBeNull();
    expect(details.packs[1]).not.toHaveProperty("updateSource");
    expect(
      (await f.store.getEffectivePractice(f.root, "first.testing.report"))?.sources[0]?.packName,
    ).toBe("first");
    expect(
      (await f.store.getEffectivePractice(f.root, "middle.testing.report"))?.sources[0]?.packName,
    ).toBe("middle");

    const check = await f.invoke(["outdated", "first"]);
    expect(check).toMatchObject({
      code: 1,
      data: { items: [{ name: "first", status: "failed", error: { code: "source.unavailable" } }] },
    });
    expect(check.text).not.toContain("do-not-echo");
    expect(check.data.items[0]).not.toHaveProperty("source");
    const single = await f.invoke(["update", "first"]);
    expect(single).toMatchObject({ code: 2, envelope: { error: { code: "source.unavailable" } } });
    expect(single.text).toContain("--registry");
    expect(single.text).not.toContain("do-not-echo");
    expect(f.selections).toBe(0);
    expect(await readFile(f.manifest, "utf8")).toBe(before);

    const batch = await f.invoke(["update"]);
    expect(batch).toMatchObject({
      code: 1,
      data: {
        items: [
          { name: "first", status: "failed" },
          { name: "middle", status: "updated" },
        ],
      },
    });
    expect(f.fetched).toEqual(["releases/middle/2.0.0"]);
    expect(JSON.parse(await readFile(f.manifest, "utf8")).packs[0].updateSource).toEqual(saved);

    const repaired = await f.invoke(["update", "first@1.0.0", "--registry", "team"]);
    expect(repaired).toMatchObject({ code: 0, data: { artifactDigest: original.artifactDigest } });
    expect((await f.invoke(["outdated", "first"])).data.items).toMatchObject([
      { name: "first", status: "available", source: "team" },
    ]);
    expect(await readFile(f.manifest, "utf8")).not.toContain("do-not-echo");
  } finally {
    await f.close();
  }
});

test("same content can explicitly change between a Registry and a directory, never storing paths", async () => {
  const f = await fixture();
  try {
    const original = await f.seed("first");
    const command = ["update", "first@1.0.0", "--registry", "team"];
    const corrected = await f.invoke(command);
    expect(corrected.data).toMatchObject({
      artifactDigest: original.artifactDigest,
      effectiveRevision: original.effectiveRevision,
      generation: original.generation + 1,
      idempotent: false,
    });
    expect((await f.invoke(command)).data).toMatchObject({
      generation: corrected.data.generation,
      idempotent: true,
    });
    await removeRegistryCatalogSource("team", f.catalogOptions);
    await addRegistryCatalogSource(
      "team",
      { kind: "remote-git", locator: "https://git.example.com/team/packs.git" },
      f.catalogOptions,
    );
    expect((await f.invoke(["outdated", "first"])).data.items).toMatchObject([
      { status: "failed", source: "team", error: { code: "source.unavailable" } },
    ]);
    const catalog = resolveLorelumPaths(f.home).registryCatalogFile;
    await writeFile(catalog, "not: [valid");
    const local = await f.invoke(["update", "--path", f.pack("first", "1.0.0")]);
    expect(local.data).toMatchObject({
      artifactDigest: original.artifactDigest,
      generation: original.generation + 2,
      effectiveRevision: original.effectiveRevision,
      source: { type: "directory" },
    });
    const n = f.descriptors;
    expect((await f.invoke(["outdated"])).data.items).toMatchObject([
      { status: "manual", source: "directory" },
    ]);
    expect((await f.invoke(["update"])).data.items).toMatchObject([
      { status: "skipped", source: "directory" },
    ]);
    expect(await f.invoke(["update", "first"])).toMatchObject({
      code: 2,
      envelope: { error: { message: expect.stringContaining("--path") } },
    });
    expect(f.descriptors).toBe(n);
    expect(await readFile(f.manifest, "utf8")).not.toContain(f.repository.path);
    expect((await f.invoke(["outdated", "first", "--registry", "team"])).data.items).toMatchObject([
      { status: "failed", error: { code: "registry.catalog-invalid" } },
    ]);
  } finally {
    await f.close();
  }
});

test.each([
  "ssh://deploy@git.example.com:2222/group/packs.git",
  "https://github.com/acme/packs.git",
  "official",
])(
  "remembers the verified %s transport and replays it with an unreadable catalog",
  async (entry) => {
    const f = await fixture();
    try {
      await f.seed("first");
      const remote = resolveRegistryRepository(entry === "official" ? undefined : entry);
      const git = gitRunnerMappingLocators({ [remote.gitUrl]: f.repository.fileUrl });
      const locators: (string | undefined)[] = [];
      const rawUrls: string[] = [];
      const readDescriptor = Object.assign(
        async (url: Parameters<typeof fetch>[0]) => {
          rawUrls.push(String(url));
          return new Response(
            await readFile(join(f.repository.path, ".lorelum", "registry.yaml"), "utf8"),
          );
        },
        { preconnect: fetch.preconnect },
      );
      const deps: Partial<InstallCommandServices> = {
        loadRegistry(locator) {
          locators.push(locator);
          return loadRegistry(locator, readDescriptor, git);
        },
        materializeRelease: (release, repository) =>
          materializeRegistryRelease(release, repository, git),
      };
      const fromAlias = entry.startsWith("ssh:");
      const catalogPath = resolveLorelumPaths(f.home).registryCatalogFile;
      if (fromAlias)
        await addRegistryCatalogSource(
          "ssh-team",
          { kind: "remote-git", locator: entry },
          f.catalogOptions,
        );
      else await writeFile(catalogPath, "invalid: [");
      const first = await f.invoke(
        ["update", "first@1.0.0", "--registry", fromAlias ? "ssh-team" : entry],
        deps,
      );
      expect(first).toMatchObject({
        code: 0,
        data: { pack: { version: "1.0.0" }, idempotent: false },
      });
      expect((await f.store.readInstalledPackVersions(f.root))[0]?.updateSource).toEqual({
        kind: "remote",
        locator: entry,
      });
      if (fromAlias) {
        await removeRegistryCatalogSource("ssh-team", f.catalogOptions);
        await writeFile(catalogPath, "invalid: [");
      }
      expect((await f.invoke(["outdated"], deps)).data.items).toMatchObject([
        { status: "available", source: entry },
      ]);
      expect(locators).toEqual(entry === "official" ? [undefined, undefined] : [entry, entry]);
      expect(rawUrls).toEqual(
        remote.transport === "raw" ? [remote.descriptorUrl!, remote.descriptorUrl!] : [],
      );
      expect(await readFile(resolveLorelumPaths(f.home).registryCatalogFile, "utf8")).toBe(
        "invalid: [",
      );
    } finally {
      await f.close();
    }
  },
);

test("a racing upgrade, removal and source correction cannot be overwritten by downloaded candidates", async () => {
  const f = await fixture();
  try {
    for (const name of names) {
      // eslint-disable-next-line no-await-in-loop -- seed independent real Store commits.
      await f.seed(name);
    }
    const report = await f.invoke(["update"], {
      async materializeLocalRelease(release, worktree) {
        const name = release.path.split("/")[1]!;
        if (name === "middle") {
          await f.store.uninstall(f.root, name);
        } else {
          const other = await decodePackDirectory(
            f.pack(name, name === "first" ? "3.0.0-beta.1" : "1.0.0"),
          );
          await f.store.upgrade(f.root, other.candidate, other.diagnostics, {
            mode: "explicit",
            source: { kind: "directory" },
          });
        }
        return materializeLocalRegistryRelease(release, worktree);
      },
    });
    expect(report.code).toBe(1);
    expect(report.data.items).toMatchObject([
      { name: "first", status: "unchanged", version: "3.0.0-beta.1" },
      { name: "middle", status: "failed", error: { code: "pack.not-installed" } },
      { name: "third", status: "failed", error: { code: "source.unavailable" } },
    ]);
    expect(await f.store.readInstalledPackVersions(f.root)).toEqual([
      { name: "first", version: "3.0.0-beta.1", updateSource: { kind: "directory" } },
      { name: "third", version: "1.0.0", updateSource: { kind: "directory" } },
    ]);
  } finally {
    await f.close();
  }
});

test("when the Store requires recovery, committed results stand and later updates aren't attempted", async () => {
  const f = await fixture();
  try {
    for (const name of names) {
      // eslint-disable-next-line no-await-in-loop -- seed independent real Store commits.
      await f.seed(name);
    }
    let fetched = 0;
    const dbPath = join(f.root.rootPath, "store.sqlite");
    let goodSqlite: Uint8Array = new Uint8Array();
    const result = await f.invoke(["update"], {
      async materializeLocalRelease(release, worktree) {
        if (++fetched === 2) {
          goodSqlite = new Uint8Array(await Bun.file(dbPath).arrayBuffer());
          await writeFile(dbPath, "corrupt sqlite bytes");
        }
        return materializeLocalRegistryRelease(release, worktree);
      },
    });
    expect(result.code).toBe(1);
    expect(result.data.items).toMatchObject([
      { status: "updated" },
      { status: "failed", error: { code: "store.recovery-required" } },
      { status: "not-attempted" },
    ]);
    expect(fetched).toBe(2);
    await writeFile(dbPath, goodSqlite);
    expect((await f.store.readInstalledPackVersions(f.root)).map(({ version }) => version)).toEqual(
      ["2.0.0", "1.0.0", "1.0.0"],
    );
  } finally {
    await f.close();
  }
});

async function interactive(
  f: { root: StorageRoot; home: string },
  input: string,
  beforeInput?: () => Promise<void>,
) {
  const prompt = Promise.withResolvers<void>();
  let text = "";
  const decoder = new TextDecoder();
  const child = Bun.spawn(
    [
      process.execPath,
      resolve(import.meta.dir, "../main.ts"),
      "--store-root",
      f.root.rootPath,
      "pack",
      "update",
      "-i",
    ],
    {
      env: { ...process.env, HOME: f.home, USERPROFILE: f.home },
      timeout: 8_000,
      terminal: {
        data(_terminal, chunk) {
          text += decoder.decode(chunk, { stream: true });
          if (text.includes("Enter to cancel:")) prompt.resolve();
        },
      },
    },
  );
  try {
    await Promise.race([
      prompt.promise,
      child.exited.then(() => {
        throw new Error(`Exited before prompting: ${text}`);
      }),
    ]);
    await beforeInput?.();
    child.terminal!.write(`${input}\n`);
    const code = await child.exited;
    return { code, text };
  } finally {
    if (child.exitCode === null) child.kill();
    child.terminal?.close();
    await child.exited;
  }
}

// Bun's subprocess PTY is POSIX-only; piped-input and Store tests run on all platforms.
const terminalTest = test.skipIf(process.platform === "win32");
terminalTest(
  "real terminal: cancel writes nothing, 1,3 commits just those Packs, all commits the rest",
  async () => {
    const f = await fixture();
    try {
      for (const name of names) {
        // eslint-disable-next-line no-await-in-loop -- seed independent real Store commits.
        await f.seed(name);
      }
      const original = await readFile(f.manifest, "utf8");
      const cancel = await interactive(f, "");
      expect(cancel.code).toBe(0);
      expect(cancel.text).toMatch(/1\. first +1\.0\.0 -> 2\.0\.0[\s\S]*2\. middle[\s\S]*3\. third/);
      expect(await readFile(f.manifest, "utf8")).toBe(original);
      expect((await interactive(f, "1,3")).code).toBe(0);
      expect(
        (await f.store.readInstalledPackVersions(f.root)).map(({ version }) => version),
      ).toEqual(["2.0.0", "1.0.0", "2.0.0"]);
      expect((await interactive(f, "all")).code).toBe(0);
      expect(
        (await f.store.readInstalledPackVersions(f.root)).map(({ version }) => version),
      ).toEqual(["2.0.0", "2.0.0", "2.0.0"]);
    } finally {
      await f.close();
    }
  },
  25_000,
);

terminalTest(
  "real terminal retains preview errors on cancel and independent commits during selection races",
  async () => {
    const f = await fixture();
    try {
      await f.seed("first");
      await f.seed("middle", "1.0.0", { kind: "local-registry", alias: "deleted" });
      await f.seed("third");
      const cancel = await interactive(f, "");
      expect(cancel.code).toBe(1);
      expect(cancel.text).toContain("registry.alias-not-found");
      const result = await interactive(f, "all", async () => {
        await f.store.uninstall(f.root, "third");
      });
      expect(result.code).toBe(1);
      expect(result.text).toMatch(/Updated +first[\s\S]*Failed +middle[\s\S]*Failed +third/);
      expect(
        (await f.store.readInstalledPackVersions(f.root)).map(({ name, version }) => [
          name,
          version,
        ]),
      ).toEqual([
        ["first", "2.0.0"],
        ["middle", "1.0.0"],
      ]);
    } finally {
      await f.close();
    }
  },
  20_000,
);

test("piped stdin: ordinary batch update exits without reading; -i fails before reading", async () => {
  const f = await fixture();
  try {
    for (const args of [["--json"], ["-i"]]) {
      const child = Bun.spawn(
        [
          process.execPath,
          resolve(import.meta.dir, "../main.ts"),
          "--store-root",
          f.root.rootPath,
          "pack",
          "update",
          ...args,
        ],
        {
          env: { ...process.env, HOME: f.home, USERPROFILE: f.home },
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
          timeout: 5_000,
        },
      );
      // Keep stdin open. A command awaiting a line cannot complete normally.
      // eslint-disable-next-line no-await-in-loop -- observe both real process exit statuses.
      const [code, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      if (args[0] === "-i") {
        expect(code).toBe(2);
        expect(stderr).toContain("terminal");
      } else {
        expect(code).toBe(0);
        expect(JSON.parse(stdout)).toMatchObject({ data: { items: [] } });
      }
    }
  } finally {
    await f.close();
  }
}, 15_000);

test("named checks ignore unrelated unavailable sources; a failed shared descriptor is read only once", async () => {
  const f = await fixture();
  try {
    const unavailable = { kind: "local-registry", alias: "unavailable" } as const;
    await addRegistryCatalogSource(
      "unavailable",
      { kind: "local-git", worktree: resolve(f.home, "deleted") },
      f.catalogOptions,
    );
    await f.seed("first", "1.0.0", unavailable);
    await f.seed("middle");
    await f.seed("third", "1.0.0", unavailable);
    const named = await f.invoke(["outdated", "middle"]);
    expect(named).toMatchObject({
      code: 0,
      data: { items: [{ name: "middle", status: "available" }] },
    });
    expect(f.descriptors).toBe(1);
    const all = await f.invoke(["outdated"]);
    expect(all).toMatchObject({
      code: 1,
      data: {
        items: [
          {
            name: "first",
            status: "failed",
            source: "unavailable",
            error: { code: "source.unavailable" },
          },
          { name: "middle", status: "available" },
          {
            name: "third",
            status: "failed",
            source: "unavailable",
            error: { code: "source.unavailable" },
          },
        ],
      },
    });
    expect(f.descriptors).toBe(3);
    expect(f.fetched).toEqual([]);
    expect(all.text).not.toContain(f.home);
  } finally {
    await f.close();
  }
});
