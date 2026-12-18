import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse, resolve } from "node:path";

import { ConfigError } from "./failure";
import {
  DEFAULT_TRIGGER_BUDGET,
  DEFAULT_TRIGGER_SETTINGS,
  MAX_TRIGGER_BUDGET_CHARS,
  isTriggerPolicyActiveForSignal,
  loadTriggerSettings,
} from "./triggers";

async function withConfigYaml<T>(
  yaml: string,
  run: (options: { filePath: string; homeDirectory: string }) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "lore-trigger-config-"));
  const homeDirectory = join(dir, "home");
  const filePath = join(dir, "config.yaml");
  try {
    await writeFile(filePath, yaml, "utf8");
    return await run({ filePath, homeDirectory });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("loadTriggerSettings", () => {
  test("defaults completely off when triggers section is absent", async () => {
    const settings = await loadTriggerSettings({}, async () => ({}));
    expect(settings).toEqual(DEFAULT_TRIGGER_SETTINGS);
    expect(isTriggerPolicyActiveForSignal(settings, { event: "before_commit" })).toBe(false);
    expect(isTriggerPolicyActiveForSignal(settings, { filePaths: ["migrations/001.sql"] })).toBe(
      false,
    );
  });

  test("parses full layered policy, legacy pack names, deduplicated trustedProjects, and partial budget", async () => {
    const repoA = resolve("/tmp/lorelum-test-repo-a");
    const repoB = resolve("/tmp/lorelum-test-repo-b");

    await withConfigYaml(
      [
        "triggers:",
        "  mode: auto",
        "  events:",
        "    before_commit: gate",
        "    before_push: hint",
        "    before_delivery:",
        "      scope: read-only",
        "  paths: inject",
        "  packs:",
        "    con: off",
        "    issue-pr-etiquette: gate",
        "  practices:",
        "    issue-pr-etiquette.pull-request.keep-secrets-out: gate",
        "  trustedProjects:",
        `    - ${JSON.stringify(repoA)}`,
        `    - ${JSON.stringify(repoA)}`,
        `    - ${JSON.stringify(repoB)}`,
        "  budget:",
        "    maxCharsPerPractice: 1200",
        "    maxCharsPerPhase: 9000",
      ].join("\n"),
      async (options) => {
        const settings = await loadTriggerSettings(options);
        expect(settings).toEqual({
          mode: "auto",
          events: {
            before_commit: "gate",
            before_push: "hint",
            before_delivery: { scope: "read-only", mode: "hint" },
          },
          paths: "inject",
          packs: {
            con: "off",
            "issue-pr-etiquette": "gate",
          },
          practices: {
            "issue-pr-etiquette.pull-request.keep-secrets-out": "gate",
          },
          trustedProjects: [repoA, repoB],
          budget: {
            maxCharsPerPractice: 1200,
            maxCharsPerEvaluation: DEFAULT_TRIGGER_BUDGET.maxCharsPerEvaluation,
            maxCharsPerPhase: 9000,
          },
        });
      },
    );
  });

  test("accepts before_delivery: off and explicit gate mode", async () => {
    const offSettings = await loadTriggerSettings({}, async () => ({
      triggers: { events: { before_delivery: "off" } },
    }));
    expect(offSettings.events.before_delivery).toBe("off");

    const gateSettings = await loadTriggerSettings({}, async () => ({
      triggers: { events: { before_delivery: { scope: "all", mode: "gate" } } },
    }));
    expect(gateSettings.events.before_delivery).toEqual({ scope: "all", mode: "gate" });
  });

  test("rejects unknown keys, gate on mode/paths, invalid pack/practice keys, bad budget, and broad trusted roots", async () => {
    const fsRoot = parse(resolve(".")).root;
    const fakeHome = resolve("/tmp/lorelum-fake-home");

    const invalidCases: readonly Record<string, unknown>[] = [
      { triggers: "auto" },
      { triggers: { unknownKey: true } },
      { triggers: { mode: "gate" } },
      { triggers: { paths: "gate" } },
      { triggers: { events: { before_merge: "hint" } } },
      { triggers: { events: { before_delivery: { scope: "read-only", mode: "inject" } } } },
      { triggers: { events: { before_delivery: { scope: "invalid" } } } },
      { triggers: { events: { before_delivery: { scope: "all", extra: true } } } },
      { triggers: { packs: { Bad_Pack: "hint" } } },
      { triggers: { practices: { single: "hint" } } },
      { triggers: { trustedProjects: "not-an-array" } },
      { triggers: { trustedProjects: ["relative/path"] } },
      { triggers: { trustedProjects: [fsRoot] } },
      { triggers: { trustedProjects: [fakeHome] } },
      { triggers: { budget: { maxCharsPerPractice: 0 } } },
      { triggers: { budget: { maxCharsPerEvaluation: MAX_TRIGGER_BUDGET_CHARS + 1 } } },
      { triggers: { budget: { maxCharsPerPhase: 1.5 } } },
      { triggers: { budget: { maxCharsPerTurn: 2400 } } },
    ];

    await Promise.all(
      invalidCases.map((doc) =>
        expect(loadTriggerSettings({ homeDirectory: fakeHome }, async () => doc)).rejects.toThrow(
          ConfigError,
        ),
      ),
    );

    // Invalid dynamic key must not leak raw path into failure.subject.
    let dynamicKeyError: ConfigError | undefined;
    try {
      await loadTriggerSettings({ homeDirectory: fakeHome }, async () => ({
        triggers: { packs: { "/private/alice/confidential": "hint" } },
      }));
    } catch (error) {
      dynamicKeyError = error as ConfigError;
    }
    expect(dynamicKeyError).toBeInstanceOf(ConfigError);
    expect(dynamicKeyError?.failure?.kind).toBe("setting");
    if (dynamicKeyError?.failure?.kind === "setting") {
      expect(dynamicKeyError.failure.subject).not.toContain("confidential");
    }

    // Symlink alias pointing to home directory must be rejected.
    if (process.platform !== "win32") {
      const root = await mkdtemp(join(tmpdir(), "lore-trigger-symlink-home-"));
      const realHome = join(root, "real-home");
      const aliasToHome = join(root, "alias-home");
      try {
        await mkdir(realHome, { recursive: true });
        await symlink(realHome, aliasToHome);
        await expect(
          loadTriggerSettings({ homeDirectory: realHome }, async () => ({
            triggers: { trustedProjects: [aliasToHome] },
          })),
        ).rejects.toThrow(ConfigError);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  });
});

describe("isTriggerPolicyActiveForSignal", () => {
  test("short-circuits empty signals even when policy is active", async () => {
    const settings = await loadTriggerSettings({}, async () => ({
      triggers: { mode: "auto" },
    }));
    expect(isTriggerPolicyActiveForSignal(settings, {})).toBe(false);
    expect(isTriggerPolicyActiveForSignal(settings, { filePaths: [] })).toBe(false);
    expect(isTriggerPolicyActiveForSignal(settings, { filePaths: [""] })).toBe(false);
  });

  test("does not short-circuit when global mode is off but a pack, practice, or matching tier is active", async () => {
    const practiceOnly = await loadTriggerSettings({}, async () => ({
      triggers: {
        mode: "off",
        practices: { "issue-pr-etiquette.pull-request.keep-secrets-out": "gate" },
      },
    }));
    expect(isTriggerPolicyActiveForSignal(practiceOnly, { event: "before_commit" })).toBe(true);

    const packOnly = await loadTriggerSettings({}, async () => ({
      triggers: {
        mode: "off",
        packs: { "api-rules": "hint" },
      },
    }));
    expect(isTriggerPolicyActiveForSignal(packOnly, { filePaths: ["migrations/001.sql"] })).toBe(
      true,
    );

    const commitOnly = await loadTriggerSettings({}, async () => ({
      triggers: {
        mode: "off",
        events: { before_commit: "auto" },
      },
    }));
    expect(isTriggerPolicyActiveForSignal(commitOnly, { event: "before_commit" })).toBe(true);
    expect(isTriggerPolicyActiveForSignal(commitOnly, { event: "before_push" })).toBe(false);
    expect(isTriggerPolicyActiveForSignal(commitOnly, { filePaths: ["a.ts"] })).toBe(false);

    const deliveryActive = await loadTriggerSettings({}, async () => ({
      triggers: {
        mode: "off",
        events: { before_delivery: { scope: "read-only" } },
      },
    }));
    expect(isTriggerPolicyActiveForSignal(deliveryActive, { event: "before_delivery" })).toBe(true);
    expect(isTriggerPolicyActiveForSignal(deliveryActive, { event: "before_commit" })).toBe(false);
  });
});
