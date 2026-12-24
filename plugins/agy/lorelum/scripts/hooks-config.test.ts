import { expect, test } from "bun:test";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";

const pluginRoot = join(import.meta.dir, "..");

interface AgyPluginManifest {
  readonly $schema?: string;
  readonly name: string;
  readonly displayName?: string;
  readonly version: string;
  readonly description?: string;
  readonly logo?: string;
  readonly suggestedPrompts?: readonly string[];
  readonly author?: { readonly name: string; readonly url?: string } | string;
  readonly homepage?: string;
  readonly repository?: string;
  readonly license?: string;
  readonly keywords?: readonly string[];
}

interface AgyHookHandler {
  readonly type?: string;
  readonly command: string;
  readonly timeout?: number;
}

interface AgyToolHookGroup {
  readonly matcher: string;
  readonly hooks: readonly AgyHookHandler[];
}

interface AgyHooksFile {
  readonly [hookName: string]: {
    readonly SessionStart?: readonly AgyHookHandler[];
    readonly PreInvocation?: readonly AgyHookHandler[];
    readonly PreToolUse?: readonly AgyToolHookGroup[];
  };
}

test("agy plugin manifest declares valid native identity and Marketplace metadata", async () => {
  const manifest = JSON.parse(
    await readFile(join(pluginRoot, "plugin.json"), "utf8"),
  ) as AgyPluginManifest;

  expect(manifest.$schema).toBe("https://antigravity.google/schemas/v1/plugin.json");
  expect(manifest.name).toBe("lorelum");
  expect(manifest.displayName).toBe("Lorelum");
  expect(manifest.version).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/);
  expect(manifest.description?.length).toBeGreaterThan(20);
  expect(manifest.logo).toBe("assets/lorelum-icon.svg");
  expect(manifest.suggestedPrompts?.length).toBe(3);
  expect(manifest.license).toBe("LicenseRef-Apache-2.0-NC");
  await expect(access(join(pluginRoot, manifest.logo!))).resolves.toBeNull();
  await expect(access(join(pluginRoot, "README.md"))).resolves.toBeNull();
  await expect(access(join(pluginRoot, "mcp_config.json"))).rejects.toThrow();
  await expect(access(join(pluginRoot, "hooks/hooks.json"))).rejects.toThrow();
});

const expectedSessionStartCommand =
  "lore hook agy || (command printf '%s\\n' '{}' 2>/dev/null || powershell -NoProfile -Command \"Write-Output '{}'\")";
const expectedPreToolUseCommand =
  "lore hook agy || (command printf '%s\\n' '{\"decision\":\"allow\"}' 2>/dev/null || powershell -NoProfile -Command \"Write-Output ('{' + [char]34 + 'decision' + [char]34 + ':' + [char]34 + 'allow' + [char]34 + '}')\")";

test("agy root hooks.json wires SessionStart, PreInvocation, and PreToolUse(run_command) to lore hook agy with fail-open fallback", async () => {
  const hooks = JSON.parse(await readFile(join(pluginRoot, "hooks.json"), "utf8")) as AgyHooksFile;
  const group = hooks.lorelum;

  expect(group).toBeDefined();
  expect(group?.SessionStart).toEqual([
    {
      type: "command",
      command: expectedSessionStartCommand,
      timeout: 10,
    },
  ]);
  expect(group?.PreInvocation).toEqual([
    {
      type: "command",
      command: expectedSessionStartCommand,
      timeout: 10,
    },
  ]);
  expect(group?.PreToolUse).toEqual([
    {
      matcher: "run_command",
      hooks: [
        {
          type: "command",
          command: expectedPreToolUseCommand,
          timeout: 10,
        },
      ],
    },
  ]);

  if (process.platform !== "win32") {
    const preFailOpen = Bun.spawnSync(
      ["sh", "-c", expectedPreToolUseCommand.replace("lore hook agy", "false")],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(preFailOpen.exitCode).toBe(0);
    expect(new TextDecoder().decode(preFailOpen.stdout)).toBe('{"decision":"allow"}\n');

    const sessionFailOpen = Bun.spawnSync(
      ["sh", "-c", expectedSessionStartCommand.replace("lore hook agy", "false")],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(sessionFailOpen.exitCode).toBe(0);
    expect(new TextDecoder().decode(sessionFailOpen.stdout)).toBe("{}\n");
  }
});

test("agy plugin packages the generated Lorelum Skill and recovery reference", async () => {
  const skill = await readFile(join(pluginRoot, "skills/lorelum/SKILL.md"), "utf8");
  const recovery = await readFile(
    join(pluginRoot, "skills/lorelum/references/semantic-query-recovery.md"),
    "utf8",
  );

  expect(skill).toContain("name: lorelum");
  expect(skill).toContain("In subagents, do not list Packs just because no Catalog is present");
  expect(skill).toContain("lore get <practice-id>");
  expect(recovery).toContain("lore logs --trace-id");
});
