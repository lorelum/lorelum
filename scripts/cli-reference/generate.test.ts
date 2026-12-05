import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { commandRegistry, type CommandDefinition } from "../../packages/cli/src/registry.js";
import { frameworkErrorCodes } from "../../packages/cli/src/runtime/errors.js";
import {
  cliReferenceTargetPaths,
  escapeMdxTableCell,
  escapeMdxText,
  parseMode,
  renderCliReferencePages,
  synchronizeCliReference,
  type ReferenceFileSystem,
} from "./generate.ts";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));

class MemoryReferenceFileSystem implements ReferenceFileSystem {
  readonly files = new Map<string, string>();
  readonly writes: string[] = [];

  async readTextFile(relativePath: string): Promise<string> {
    const content = this.files.get(relativePath);
    if (content === undefined) {
      throw Object.assign(new Error(`Missing file: ${relativePath}`), { code: "ENOENT" });
    }
    return content;
  }

  async writeTextFile(relativePath: string, content: string): Promise<void> {
    this.files.set(relativePath, content);
    this.writes.push(relativePath);
  }
}

test("parseMode requires exactly one explicit mode", () => {
  expect(parseMode(["--write"])).toBe("write");
  expect(parseMode(["--check"])).toBe("check");
  expect(() => parseMode([])).toThrow();
  expect(() => parseMode(["--write", "--check"])).toThrow();
});

test("escapes MDX-significant characters safely in prose and table cells", () => {
  expect(escapeMdxText("Use <text> with {vars} and \\slash")).toBe(
    "Use &lt;text&gt; with \\{vars\\} and \\\\slash",
  );
  expect(escapeMdxTableCell("a | b <c> {d}")).toBe("a \\| b &lt;c&gt; \\{d\\}");
});

test("reflects newly added namespace commands and changed defaults in both EN and ZH", () => {
  const customCommand: CommandDefinition = {
    name: "pack.verify",
    summary: "Verify a Pack's digest <sha256> and {layout} | integrity.",
    positionals: [{ name: "pack", required: true }],
    options: [
      {
        longFlag: "--depth",
        description: "Verification depth.",
        value: { name: "level", required: true },
        optionRequired: false,
        defaultValue: "strict",
        values: ["fast", "strict"],
      },
    ],
    resultSchema: { type: "object" },
    errorCodes: frameworkErrorCodes,
    exitCodes: [0, 2],
    handler: () => ({ data: {} }),
  };

  const pages = renderCliReferencePages([...commandRegistry, customCommand]);
  for (const page of [pages.en, pages.zh]) {
    expect(page).toContain("### pack");
    expect(page).toContain("#### verify");
    expect(page).toContain("lore pack verify <pack> [options]");
    expect(page).toContain("Default: strict.");
    expect(page).toContain("fast \\| strict");
    expect(page).toContain("&lt;sha256&gt;");
    expect(page).toContain("\\{layout\\}");
    expect(page).toContain("`<alias\\|official>`");
    expect(page).toContain("lore describe pack.verify --json");
  }
});

test("check mode is read-only and flags missing or stale generated files", async () => {
  const memory = new MemoryReferenceFileSystem();
  expect(
    await synchronizeCliReference({ repositoryRoot, mode: "check", fileSystem: memory }),
  ).toEqual([cliReferenceTargetPaths.en, cliReferenceTargetPaths.zh]);
  expect(memory.writes).toEqual([]);

  const written = await synchronizeCliReference({
    repositoryRoot,
    mode: "write",
    fileSystem: memory,
  });
  expect(written).toEqual([cliReferenceTargetPaths.en, cliReferenceTargetPaths.zh]);

  memory.writes.length = 0;
  expect(
    await synchronizeCliReference({ repositoryRoot, mode: "check", fileSystem: memory }),
  ).toEqual([]);
  expect(memory.writes).toEqual([]);

  memory.files.set(cliReferenceTargetPaths.en, "stale\n");
  expect(
    await synchronizeCliReference({ repositoryRoot, mode: "check", fileSystem: memory }),
  ).toEqual([cliReferenceTargetPaths.en]);
  expect(memory.writes).toEqual([]);
});

test("the current checkout has no generated CLI reference drift", async () => {
  const differences = await synchronizeCliReference({
    repositoryRoot,
    mode: "check",
  });
  expect(differences).toEqual([]);
});
