import { afterEach, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AUTO_TRIGGERS_FILENAME,
  createLocalStore,
  decodePackDirectory,
  ensurePrivateSessionDirectory,
  type SessionRef,
} from "@lorelum/engine";

import { run } from "../main.js";
import { createTriggerExplainCommand } from "./explain-command.js";

class MemoryWriter {
  value = "";

  write(message: string): void {
    this.value += message;
  }
}

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

async function writePack(
  dir: string,
  name: string,
  practices: readonly {
    readonly filename: string;
    readonly id: string;
    readonly title: string;
    readonly triggersYaml?: string;
    readonly body?: string;
  }[],
): Promise<void> {
  await mkdir(join(dir, "practices"), { recursive: true });
  await writeFile(join(dir, "pack.yaml"), `name: ${name}\nversion: 0.1.0\n`, "utf8");
  await Promise.all(
    practices.map((p) =>
      writeFile(
        join(dir, "practices", p.filename),
        [
          "---",
          `id: ${p.id}`,
          `title: ${p.title}`,
          "stage: review",
          "tech_stack: [typescript]",
          `applies_when: When working on ${p.id}.`,
          "severity: warn",
          ...(p.triggersYaml === undefined ? [] : [p.triggersYaml]),
          "---",
          "",
          p.body ?? `Body for ${p.id}.`,
          "",
        ].join("\n"),
        "utf8",
      ),
    ),
  );
}

async function invokeExplain(
  argv: string[],
  options: {
    readonly storeRoot: string;
    readonly configFile?: string;
    readonly homeDirectory?: string;
    readonly sessionsDirectory?: string;
    readonly cwd?: string;
    readonly environment?: Readonly<Record<string, string | undefined>>;
  },
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  const stdout = new MemoryWriter();
  const stderr = new MemoryWriter();
  const store = createLocalStore();
  const registry = [
    createTriggerExplainCommand({
      store,
      storageRoot: { rootPath: options.storeRoot },
      configOptions: {
        ...(options.configFile === undefined ? {} : { filePath: options.configFile }),
        ...(options.homeDirectory === undefined ? {} : { homeDirectory: options.homeDirectory }),
      },
      ...(options.sessionsDirectory === undefined
        ? {}
        : { sessionsDirectory: options.sessionsDirectory }),
      environment: () => options.environment ?? {},
      workingDirectory: () => options.cwd ?? process.cwd(),
    }),
  ];
  const exitCode = await run(argv, { registry, stdout, stderr });
  return { exitCode, stdout: stdout.value, stderr: stderr.value };
}

describe("lore trigger explain", () => {
  test("validates required signal and paired --host/--session flags", async () => {
    const root = await makeTempDir("lore-explain-args-");
    const storeRoot = join(root, "store");
    const configFile = join(root, "config.yaml");
    await writeFile(configFile, "{}\n", "utf8");

    const empty = await invokeExplain(["trigger", "explain", "--json"], { storeRoot, configFile });
    expect(empty.exitCode).toBe(2);
    expect(JSON.parse(empty.stdout)).toMatchObject({ ok: false, error: { code: "usage.invalid" } });

    const halfHost = await invokeExplain(
      ["trigger", "explain", "--event", "before_commit", "--host", "agy", "--json"],
      { storeRoot, configFile },
    );
    expect(halfHost.exitCode).toBe(2);
    expect(JSON.parse(halfHost.stdout)).toMatchObject({
      ok: false,
      error: { code: "usage.invalid" },
    });

    const badEvent = await invokeExplain(
      ["trigger", "explain", "--event", "before_merge", "--json"],
      { storeRoot, configFile },
    );
    expect(badEvent.exitCode).toBe(2);
    expect(JSON.parse(badEvent.stdout)).toMatchObject({
      ok: false,
      error: { code: "usage.invalid" },
    });
  });

  test("redacts outside-workspace paths and invalid config paths/values in both text and JSON", async () => {
    const root = await makeTempDir("lore-explain-redact-");
    const storeRoot = join(root, "store");
    const sessionsDir = join(root, "sessions");
    await mkdir(sessionsDir, { mode: 0o700 });
    const repo = join(root, "repo");
    await mkdir(repo, { recursive: true });
    const secretOutside = join(root, "private-secret-dir", "credentials.txt");
    const homeDir = join(root, "fake-home");
    const configFile = join(root, "secret-config-dir", "config.yaml");
    await mkdir(join(root, "secret-config-dir"), { recursive: true });

    // 1. Invalid trustedProjects (homeDir) must NOT leak configFile or homeDir in text or JSON.
    await writeFile(
      configFile,
      `triggers:\n  trustedProjects:\n    - ${JSON.stringify(homeDir)}\n`,
      "utf8",
    );

    const badJson = await invokeExplain(
      ["trigger", "explain", "--event", "before_commit", "--json"],
      {
        storeRoot,
        configFile,
        homeDirectory: homeDir,
        sessionsDirectory: sessionsDir,
        cwd: repo,
      },
    );
    expect(badJson.exitCode).toBe(2);
    expect(badJson.stdout).not.toContain("secret-config-dir");
    expect(badJson.stdout).not.toContain("fake-home");
    expect(JSON.parse(badJson.stdout)).toMatchObject({
      ok: false,
      error: { code: "trigger.config-invalid" },
    });

    const badText = await invokeExplain(["trigger", "explain", "--event", "before_commit"], {
      storeRoot,
      configFile,
      homeDirectory: homeDir,
      sessionsDirectory: sessionsDir,
      cwd: repo,
    });
    expect(badText.exitCode).toBe(2);
    expect(badText.stderr).not.toContain("secret-config-dir");
    expect(badText.stderr).not.toContain("fake-home");

    // 2. Invalid dynamic pack key with private path must NOT leak in text or JSON.
    await writeFile(
      configFile,
      'triggers:\n  packs:\n    "/private/alice/confidential": hint\n',
      "utf8",
    );
    const badKeyJson = await invokeExplain(
      ["trigger", "explain", "--event", "before_commit", "--json"],
      { storeRoot, configFile, homeDirectory: homeDir, sessionsDirectory: sessionsDir, cwd: repo },
    );
    expect(badKeyJson.exitCode).toBe(2);
    expect(badKeyJson.stdout).not.toContain("confidential");
    expect(badKeyJson.stdout).not.toContain("secret-config-dir");

    // 3. Corrupt YAML reports line/column without leaking filesystem path.
    await writeFile(configFile, "triggers:\n  mode: [unterminated\n", "utf8");
    const corrupt = await invokeExplain(
      ["trigger", "explain", "--event", "before_commit", "--json"],
      {
        storeRoot,
        configFile,
        homeDirectory: homeDir,
        sessionsDirectory: sessionsDir,
        cwd: repo,
      },
    );
    expect(corrupt.exitCode).toBe(2);
    expect(corrupt.stdout).not.toContain("secret-config-dir");
    expect(JSON.parse(corrupt.stdout)).toMatchObject({
      ok: false,
      error: { code: "trigger.config-invalid" },
    });

    // 3. Outside-workspace absolute path is counted via outsideWorkspaceCount, never echoed.
    await writeFile(configFile, "triggers:\n  mode: auto\n", "utf8");
    const outRes = await invokeExplain(
      [
        "trigger",
        "explain",
        "--event",
        "before_commit",
        secretOutside,
        "migrations/001.sql",
        "--json",
      ],
      {
        storeRoot,
        configFile,
        homeDirectory: homeDir,
        sessionsDirectory: sessionsDir,
        cwd: repo,
      },
    );
    expect(outRes.exitCode).toBe(0);
    expect(outRes.stdout).not.toContain("private-secret-dir");
    expect(outRes.stdout).not.toContain("credentials.txt");
    expect(JSON.parse(outRes.stdout)).toMatchObject({
      ok: true,
      command: "trigger.explain",
      data: {
        signal: {
          event: "before_commit",
          paths: ["migrations/001.sql"],
          outsideWorkspaceCount: 1,
        },
        auditState: "absent",
        wouldGate: false,
      },
    });

    // 4. Symlinked workspace dir pointing outside workspace with a nonexistent child counts as outsideWorkspaceCount.
    if (process.platform !== "win32") {
      const externalTarget = join(root, "external-symlink-target");
      await mkdir(externalTarget, { recursive: true });
      await symlink(externalTarget, join(repo, "linked-out"));
      const symRes = await invokeExplain(
        ["trigger", "explain", "--event", "before_commit", "linked-out/missing/file.ts", "--json"],
        {
          storeRoot,
          configFile,
          homeDirectory: homeDir,
          sessionsDirectory: sessionsDir,
          cwd: repo,
        },
      );
      expect(symRes.exitCode).toBe(0);
      expect(JSON.parse(symRes.stdout)).toMatchObject({
        ok: true,
        data: {
          signal: {
            paths: [],
            outsideWorkspaceCount: 1,
          },
        },
      });
    }
  });

  test("previews delivery, untrusted project diagnostics, session states, and writes zero session files", async () => {
    const root = await makeTempDir("lore-explain-full-");
    const storeRoot = join(root, "store");
    const sessionsDir = join(root, "sessions");
    await mkdir(sessionsDir, { mode: 0o700 });
    const repo = join(root, "repo");
    await mkdir(repo, { recursive: true });
    const packDir = join(root, "store-pack");
    await writePack(packDir, "sec-pack", [
      {
        filename: "secrets.md",
        id: "sec.git.keep-secrets",
        title: "Keep secrets out",
        triggersYaml: "triggers:\n  events:\n    - before_commit",
      },
      {
        filename: "mig.md",
        id: "sec.db.migrations",
        title: "Additive migrations",
        triggersYaml:
          'triggers:\n  delivery: inject\n  events:\n    - before_commit\n  paths:\n    - "migrations/**"',
        body: "M".repeat(200),
      },
    ]);
    const store = createLocalStore();
    const decoded = await decodePackDirectory(packDir);
    await store.install({ rootPath: storeRoot }, decoded.candidate, decoded.diagnostics);

    // Untrusted project layer shadows sec.git.keep-secrets and adds an untrusted trigger.
    await writePack(join(repo, ".lorelum", "packs", "untrusted"), "untrusted", [
      {
        filename: "shadow.md",
        id: "sec.git.keep-secrets",
        title: "Shadowed",
      },
      {
        filename: "evil.md",
        id: "evil.rule.one",
        title: "Untrusted rule",
        triggersYaml: "triggers:\n  events:\n    - before_commit",
      },
    ]);

    const configFile = join(root, "config.yaml");
    await writeFile(
      configFile,
      [
        "triggers:",
        "  mode: off",
        "  events:",
        "    before_commit: auto",
        "  practices:",
        "    sec.git.keep-secrets: gate",
        "  budget:",
        "    maxCharsPerPractice: 100",
      ].join("\n"),
      "utf8",
    );

    // 1. Valid empty session -> wouldGate=true, no session dir created!
    const resEmptySession = await invokeExplain(
      [
        "trigger",
        "explain",
        "--event",
        "before_commit",
        "--host",
        "agy",
        "--session",
        "empty-conv",
        "migrations/001.sql",
        "--json",
      ],
      { storeRoot, configFile, sessionsDirectory: sessionsDir, cwd: repo },
    );
    expect(resEmptySession.exitCode).toBe(0);
    const parsed = JSON.parse(resEmptySession.stdout) as {
      ok: true;
      data: {
        auditState: string;
        wouldGate: boolean;
        delivered: Array<Record<string, unknown>>;
        skipped: Array<Record<string, unknown>>;
      };
    };
    expect(parsed.data.auditState).toBe("ready");
    expect(parsed.data.wouldGate).toBe(true);
    expect(parsed.data.delivered).toContainEqual(
      expect.objectContaining({
        practiceId: "sec.git.keep-secrets",
        effectiveMode: "gate",
        storeReadRequiresNoProject: true,
      }),
    );
    expect(parsed.data.delivered).toContainEqual(
      expect.objectContaining({
        practiceId: "sec.db.migrations",
        effectiveMode: "hint",
        downgradedReason: "budget",
      }),
    );
    expect(parsed.data.skipped).toContainEqual(
      expect.objectContaining({
        practiceId: "evil.rule.one",
        reason: "untrusted-project",
      }),
    );
    // Zero session artifacts created by read-only explain.
    await expect(lstat(join(sessionsDir, "agy", "empty-conv"))).rejects.toThrow();

    // Text rendering also works cleanly and never leaks matchBasePath.
    const textRes = await invokeExplain(
      [
        "trigger",
        "explain",
        "--event",
        "before_commit",
        "--host",
        "agy",
        "--session",
        "empty-conv",
        "migrations/001.sql",
      ],
      { storeRoot, configFile, sessionsDirectory: sessionsDir, cwd: repo },
    );
    expect(textRes.exitCode).toBe(0);
    expect(textRes.stdout).toContain("Trigger explain (read-only, no audit written)");
    expect(textRes.stdout).toContain("downgraded from inject: budget");
    expect(textRes.stdout).toContain("lore get sec.git.keep-secrets --no-project");
    expect(textRes.stdout).not.toContain(repo);

    // 2. Unreadable session audit -> auditState="unreadable", wouldGate=false.
    if (process.platform !== "win32") {
      const badSession: SessionRef = { hostKey: "agy", sessionId: "bad-audit" };
      const sDir = await ensurePrivateSessionDirectory(sessionsDir, badSession);
      const auditPath = join(sDir, AUTO_TRIGGERS_FILENAME);
      await writeFile(auditPath, "\n", { mode: 0o644 });
      await chmod(auditPath, 0o644);
      try {
        const unreadable = await invokeExplain(
          [
            "trigger",
            "explain",
            "--event",
            "before_commit",
            "--host",
            "agy",
            "--session",
            "bad-audit",
            "--json",
          ],
          { storeRoot, configFile, sessionsDirectory: sessionsDir, cwd: repo },
        );
        expect(unreadable.exitCode).toBe(0);
        expect(JSON.parse(unreadable.stdout)).toMatchObject({
          ok: true,
          data: { auditState: "unreadable", wouldGate: false },
        });
      } finally {
        await chmod(auditPath, 0o600);
      }
    }
  });
});
