import { describe, expect, test } from "bun:test";
import { ConfigError } from "@lorelum/config";
import type { ListPackDetailsResult, StorageRoot } from "@lorelum/engine";
import { DEFAULT_AGENT_HOOK_SETTINGS } from "../agent-settings.js";
import type { HookServiceOverrides } from "../command.js";
import { invokeHook } from "../endpoint.test-helper.js";
import type { TextInput } from "../types.js";

class MemoryWriter {
  value = "";
  write(message: string): void {
    this.value += message;
  }
}

function input(value: string | Record<string, unknown>): TextInput {
  return { text: async () => (typeof value === "string" ? value : JSON.stringify(value)) };
}

const sampleStorageRoot: StorageRoot = {
  rootPath: "/tmp/lorelum-store",
};

const samplePacks: ListPackDetailsResult = {
  generation: 1,
  effectiveRevision: 2,
  packs: [
    {
      name: "agentic-coding",
      version: "0.9.1",
      packRoot: "/tmp/lorelum-store/packs/agentic-coding/current",
      description: "Decision-focused Practices for AI agents.",
      applies_to: ["agentic-coding"],
    },
  ],
};

function createServices(
  overrides: Partial<HookServiceOverrides> = {},
): Partial<HookServiceOverrides> {
  return {
    list: {
      async listPackDetails() {
        return samplePacks;
      },
    },
    storageRoot: sampleStorageRoot,
    agentHookSettings: async () => DEFAULT_AGENT_HOOK_SETTINGS,
    subagentPackCatalog: async () => false,
    autoUpdate: {
      async poll() {
        return undefined;
      },
    },
    practiceHints: {
      async readRecentHints() {
        return [];
      },
    },
    platform: "darwin",
    ...overrides,
  };
}

describe("lore hook agy", () => {
  test("SessionStart delivers Pack Catalog and optional update notice for Main", async () => {
    let polledWithDeliver: boolean | undefined;
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();

    const exitCode = await invokeHook("agy", {
      stdin: input({
        hookEventName: "SessionStart",
        conversationId: "main-conv-1",
        rootConversationId: "main-conv-1",
      }),
      stdout,
      stderr,
      services: createServices({
        autoUpdate: {
          async poll(deliver) {
            polledWithDeliver = deliver;
            return "Lorelum 0.1.0-alpha.9 is available. Run `lore update` to inspect.";
          },
        },
      }),
    });

    expect(exitCode).toBe(0);
    expect(stderr.value).toBe("");
    expect(polledWithDeliver).toBe(true);
    const response = JSON.parse(stdout.value);
    expect(response.hookSpecificOutput).toBeUndefined();
    expect(response.additional_context).toBeUndefined();
    expect(response.injectSteps).toHaveLength(1);
    const message = response.injectSteps[0].systemMessage.systemMessage as string;
    expect(message).toContain("agentic-coding");
    expect(message).toContain("Lorelum 0.1.0-alpha.9 is available.");
  });

  test("SessionStart treats missing rootConversationId as Main fallback", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();

    await invokeHook("agy", {
      stdin: input({
        hookEventName: "SessionStart",
        conversationId: "main-conv-2",
      }),
      stdout,
      stderr,
      services: createServices(),
    });

    expect(stderr.value).toBe("");
    const response = JSON.parse(stdout.value);
    expect(response.injectSteps).toHaveLength(1);
    expect(response.injectSteps[0].systemMessage.systemMessage).toContain("agentic-coding");
  });

  test("SessionStart for subagent injects only originating-Main read hints by default", async () => {
    let listCalled = false;
    let updatePolled = false;
    let queriedSession: { hostKey: string; sessionId: string } | undefined;
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();

    await invokeHook("agy", {
      stdin: input({
        hookEventName: "SessionStart",
        conversationId: "sub-conv-1",
        rootConversationId: "main-conv-1",
      }),
      stdout,
      stderr,
      services: createServices({
        list: {
          async listPackDetails() {
            listCalled = true;
            return samplePacks;
          },
        },
        autoUpdate: {
          async poll() {
            updatePolled = true;
            return "should not be delivered";
          },
        },
        practiceHints: {
          async readRecentHints(hostKey, sessionId) {
            queriedSession = { hostKey, sessionId };
            return [
              {
                id: "agentic-coding.planning.decide-scope",
                digest: "sha256:aaa",
                title: "Decide Scope Before Work",
                appliesWhen: "before planning",
              },
            ];
          },
        },
      }),
    });

    expect(stderr.value).toBe("");
    expect(listCalled).toBe(false);
    expect(updatePolled).toBe(false);
    expect(queriedSession).toEqual({ hostKey: "agy", sessionId: "main-conv-1" });
    const response = JSON.parse(stdout.value);
    expect(response.injectSteps).toHaveLength(1);
    const text = response.injectSteps[0].systemMessage.systemMessage as string;
    expect(text).toContain("agentic-coding.planning.decide-scope");
    expect(text).not.toContain("Installed Lorelum Knowledge Packs");
  });

  test("SessionStart for subagent returns {} when no hints exist and opt-in Catalog is false", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();

    await invokeHook("agy", {
      stdin: input({
        hookEventName: "SessionStart",
        conversationId: "sub-conv-2",
        rootConversationId: "main-conv-1",
      }),
      stdout,
      stderr,
      services: createServices(),
    });

    expect(stderr.value).toBe("");
    expect(stdout.value).toBe("{}\n");
  });

  test("SessionStart for subagent delivers Catalog and hints when subagentPackCatalog is true", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();

    await invokeHook("agy", {
      stdin: input({
        hookEventName: "SessionStart",
        conversationId: "sub-conv-3",
        rootConversationId: "main-conv-1",
      }),
      stdout,
      stderr,
      services: createServices({
        subagentPackCatalog: async () => true,
        practiceHints: {
          async readRecentHints() {
            return [
              {
                id: "backend-engineering.retry.idempotency",
                digest: "sha256:bbb",
                title: "Idempotent Retries",
              },
            ];
          },
        },
      }),
    });

    expect(stderr.value).toBe("");
    const response = JSON.parse(stdout.value);
    expect(response.injectSteps).toHaveLength(2);
    expect(response.injectSteps[0].systemMessage.systemMessage).toContain("agentic-coding");
    expect(response.injectSteps[1].systemMessage.systemMessage).toContain(
      "backend-engineering.retry.idempotency",
    );
  });

  test("SessionStart for subagent keeps Catalog when Backend hints fail", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();

    await invokeHook("agy", {
      stdin: input({
        hookEventName: "SessionStart",
        conversationId: "sub-conv-4",
        rootConversationId: "main-conv-1",
      }),
      stdout,
      stderr,
      services: createServices({
        subagentPackCatalog: async () => true,
        practiceHints: {
          async readRecentHints() {
            throw new Error("backend unavailable");
          },
        },
      }),
    });

    expect(stderr.value).toBe("");
    const response = JSON.parse(stdout.value);
    expect(response.injectSteps).toHaveLength(1);
    expect(response.injectSteps[0].systemMessage.systemMessage).toContain("agentic-coding");
  });

  test("SessionStart for subagent still delivers hints when subagentPackCatalog config fails", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();

    await invokeHook("agy", {
      stdin: input({
        hookEventName: "SessionStart",
        conversationId: "sub-conv-5",
        rootConversationId: "main-conv-1",
      }),
      stdout,
      stderr,
      services: createServices({
        subagentPackCatalog: async () => {
          throw new ConfigError();
        },
        practiceHints: {
          async readRecentHints() {
            return [
              {
                id: "agentic-coding.planning.scope",
                digest: "sha256:ccc",
                title: "Scope Control",
              },
            ];
          },
        },
      }),
    });

    expect(stderr.value).toBe("");
    const response = JSON.parse(stdout.value);
    expect(response.injectSteps).toHaveLength(1);
    expect(response.injectSteps[0].systemMessage.systemMessage).toContain(
      "agentic-coding.planning.scope",
    );
  });

  test("SessionStart degrades cleanly to {} on Store error", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();

    const exitCode = await invokeHook("agy", {
      stdin: input({
        hookEventName: "SessionStart",
        conversationId: "main-conv-3",
        rootConversationId: "main-conv-3",
      }),
      stdout,
      stderr,
      services: createServices({
        list: {
          async listPackDetails() {
            throw new Error("store unreadable");
          },
        },
      }),
    });

    expect(exitCode).toBe(0);
    expect(stdout.value).toBe("{}\n");
    expect(stderr.value).toContain("lore hook agy degraded: store unreadable");
  });

  test("PreToolUse rewrites run_command containing lore on macOS/Linux with decision allow", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();

    const exitCode = await invokeHook("agy", {
      stdin: input({
        hookEventName: "PreToolUse",
        conversationId: "main-conv-1",
        toolCall: {
          id: "call_1",
          name: "run_command",
          args: {
            CommandLine: "lore get agentic-coding.planning.scope",
            WaitMsBeforeAsync: 5000,
          },
        },
      }),
      stdout,
      stderr,
      services: createServices({ platform: "darwin" }),
    });

    expect(exitCode).toBe(0);
    expect(stderr.value).toBe("");
    const response = JSON.parse(stdout.value);
    expect(response).toEqual({
      decision: "allow",
      overwrite: {
        CommandLine:
          "export LORELUM_HOST_KEY='agy'\nexport LORELUM_HOST_SESSION_ID='main-conv-1'\nlore get agentic-coding.planning.scope",
      },
    });
  });

  test.each([
    "bun test",
    'git commit -m "feat(hints): add lore hint working-set management"',
    'gh pr create --title "fix lore hook" --body "mentions lore query"',
    "python3 - <<'PY'\nprint(\"lore\")\nPY",
  ])(
    "PreToolUse passes through non-lore run_command (%s) in default lore-only mode with decision allow",
    async (commandLine) => {
      const stdout = new MemoryWriter();
      const stderr = new MemoryWriter();

      await invokeHook("agy", {
        stdin: input({
          hookEventName: "PreToolUse",
          conversationId: "main-conv-1",
          toolCall: {
            id: "call_2",
            name: "run_command",
            args: { CommandLine: commandLine },
          },
        }),
        stdout,
        stderr,
        services: createServices({ platform: "linux" }),
      });

      expect(stderr.value).toBe("");
      expect(stdout.value).toBe('{"decision":"allow"}\n');
    },
  );

  test("PreToolUse rewrites rtk-wrapped lore run_command in default lore-only mode", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();

    await invokeHook("agy", {
      stdin: input({
        hookEventName: "PreToolUse",
        conversationId: "main-conv-1",
        toolCall: {
          id: "call_2b",
          name: "run_command",
          args: { CommandLine: "rtk proxy lore get agentic-coding.planning.scope" },
        },
      }),
      stdout,
      stderr,
      services: createServices({ platform: "darwin" }),
    });

    expect(stderr.value).toBe("");
    expect(JSON.parse(stdout.value)).toEqual({
      decision: "allow",
      overwrite: {
        CommandLine:
          "export LORELUM_HOST_KEY='agy'\nexport LORELUM_HOST_SESSION_ID='main-conv-1'\nrtk proxy lore get agentic-coding.planning.scope",
      },
    });
  });

  test("PreToolUse rewrites any run_command in all-shell mode and skips non-run_command tools", async () => {
    const shellStdout = new MemoryWriter();
    const shellStderr = new MemoryWriter();
    await invokeHook("agy", {
      stdin: input({
        hookEventName: "PreToolUse",
        conversationId: "main-conv-1",
        toolCall: {
          id: "call_3",
          name: "run_command",
          args: { CommandLine: "sh ./scripts/run.sh" },
        },
      }),
      stdout: shellStdout,
      stderr: shellStderr,
      services: createServices({
        platform: "linux",
        agentHookSettings: async () => ({ shellSessionInjection: "all-shell" }),
      }),
    });
    expect(shellStderr.value).toBe("");
    expect(JSON.parse(shellStdout.value)).toEqual({
      decision: "allow",
      overwrite: {
        CommandLine:
          "export LORELUM_HOST_KEY='agy'\nexport LORELUM_HOST_SESSION_ID='main-conv-1'\nsh ./scripts/run.sh",
      },
    });

    const otherStdout = new MemoryWriter();
    const otherStderr = new MemoryWriter();
    await invokeHook("agy", {
      stdin: input({
        hookEventName: "PreToolUse",
        conversationId: "main-conv-1",
        toolCall: {
          id: "call_4",
          name: "read_file",
          args: { Path: "/tmp/file.ts" },
        },
      }),
      stdout: otherStdout,
      stderr: otherStderr,
      services: createServices({
        platform: "linux",
        agentHookSettings: async () => ({ shellSessionInjection: "all-shell" }),
      }),
    });
    expect(otherStderr.value).toBe("");
    expect(otherStdout.value).toBe('{"decision":"allow"}\n');
  });

  test("PreToolUse rewrites run_command invoking lore on Windows with PowerShell syntax and decision allow", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();

    const exitCode = await invokeHook("agy", {
      stdin: input({
        hookEventName: "PreToolUse",
        conversationId: "parent'one",
        toolCall: {
          id: "call_5",
          name: "run_command",
          args: {
            CommandLine: "Set-Location C:\\repo; lore get agentic-coding.planning.scope",
            WaitMsBeforeAsync: 5000,
          },
        },
      }),
      stdout,
      stderr,
      services: createServices({ platform: "win32" }),
    });

    expect(exitCode).toBe(0);
    expect(stderr.value).toBe("");
    expect(JSON.parse(stdout.value)).toEqual({
      decision: "allow",
      overwrite: {
        CommandLine:
          "$env:LORELUM_HOST_KEY = 'agy'\n" +
          "$env:LORELUM_HOST_SESSION_ID = 'parent''one'\n" +
          "Set-Location C:\\repo; lore get agentic-coding.planning.scope",
      },
    });
  });

  test.each([
    "lore query 'how to test recovery'",
    "C:\\tools\\lore.cmd get practice.id",
    '& "C:\\Program Files\\Lorelum\\lore.exe" get practice.id',
    "rtk proxy lore get practice.id",
  ])(
    "PreToolUse rewrites Windows PowerShell lore invocation (%s) in default lore-only mode",
    async (commandLine) => {
      const stdout = new MemoryWriter();
      const stderr = new MemoryWriter();

      const exitCode = await invokeHook("agy", {
        stdin: input({
          hookEventName: "PreToolUse",
          conversationId: "main-conv-1",
          toolCall: {
            id: "call_5a",
            name: "run_command",
            args: { CommandLine: commandLine },
          },
        }),
        stdout,
        stderr,
        services: createServices({ platform: "win32" }),
      });

      expect(exitCode).toBe(0);
      expect(stderr.value).toBe("");
      expect(JSON.parse(stdout.value)).toEqual({
        decision: "allow",
        overwrite: {
          CommandLine:
            "$env:LORELUM_HOST_KEY = 'agy'\n" +
            "$env:LORELUM_HOST_SESSION_ID = 'main-conv-1'\n" +
            commandLine,
        },
      });
    },
  );

  test.each([
    "Get-Location",
    "bun test",
    'git commit -m "feat(agy): add lore PreToolUse support"',
    'Write-Output "lore get practice.id"',
    '$cmd = "lore"',
    "# lore get practice.id\nGet-Location",
    "Write-Output @'\nlore get practice.id\n'@",
  ])(
    "PreToolUse passes through non-lore Windows PowerShell run_command (%s) in default lore-only mode",
    async (commandLine) => {
      const stdout = new MemoryWriter();
      const stderr = new MemoryWriter();

      const exitCode = await invokeHook("agy", {
        stdin: input({
          hookEventName: "PreToolUse",
          conversationId: "main-conv-1",
          toolCall: {
            id: "call_5b",
            name: "run_command",
            args: { CommandLine: commandLine },
          },
        }),
        stdout,
        stderr,
        services: createServices({ platform: "win32" }),
      });

      expect(exitCode).toBe(0);
      expect(stderr.value).toBe("");
      expect(stdout.value).toBe('{"decision":"allow"}\n');
    },
  );

  test("PreToolUse rewrites any Windows PowerShell run_command in all-shell mode and skips non-run_command tools", async () => {
    const shellStdout = new MemoryWriter();
    const shellStderr = new MemoryWriter();
    await invokeHook("agy", {
      stdin: input({
        hookEventName: "PreToolUse",
        conversationId: "main-conv-1",
        toolCall: {
          id: "call_5c",
          name: "run_command",
          args: { CommandLine: ".\\scripts\\run.ps1" },
        },
      }),
      stdout: shellStdout,
      stderr: shellStderr,
      services: createServices({
        platform: "win32",
        agentHookSettings: async () => ({ shellSessionInjection: "all-shell" }),
      }),
    });
    expect(shellStderr.value).toBe("");
    expect(JSON.parse(shellStdout.value)).toEqual({
      decision: "allow",
      overwrite: {
        CommandLine:
          "$env:LORELUM_HOST_KEY = 'agy'\n" +
          "$env:LORELUM_HOST_SESSION_ID = 'main-conv-1'\n" +
          ".\\scripts\\run.ps1",
      },
    });

    const otherStdout = new MemoryWriter();
    const otherStderr = new MemoryWriter();
    await invokeHook("agy", {
      stdin: input({
        hookEventName: "PreToolUse",
        conversationId: "main-conv-1",
        toolCall: {
          id: "call_5d",
          name: "read_file",
          args: { Path: "C:\\repo\\file.ts" },
        },
      }),
      stdout: otherStdout,
      stderr: otherStderr,
      services: createServices({
        platform: "win32",
        agentHookSettings: async () => ({ shellSessionInjection: "all-shell" }),
      }),
    });
    expect(otherStderr.value).toBe("");
    expect(otherStdout.value).toBe('{"decision":"allow"}\n');
  });

  test("PreToolUse skips rewrite conservatively on unsupported platforms", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();

    await invokeHook("agy", {
      stdin: input({
        hookEventName: "PreToolUse",
        conversationId: "main-conv-1",
        toolCall: {
          id: "call_5e",
          name: "run_command",
          args: { CommandLine: "lore get practice.id" },
        },
      }),
      stdout,
      stderr,
      services: createServices({ platform: "freebsd" }),
    });

    expect(stderr.value).toBe("");
    expect(stdout.value).toBe('{"decision":"allow"}\n');
  });

  test.skipIf(process.platform !== "win32")(
    "Windows PowerShell PreToolUse rewrite passes session identity without changing exit status",
    async () => {
      const stdout = new MemoryWriter();
      const stderr = new MemoryWriter();

      await invokeHook("agy", {
        stdin: input({
          hookEventName: "PreToolUse",
          conversationId: "parent'one",
          toolCall: {
            id: "call_5f",
            name: "run_command",
            args: {
              CommandLine:
                'cmd.exe /C "echo %LORELUM_HOST_KEY%/%LORELUM_HOST_SESSION_ID%"\nexit 23',
            },
          },
        }),
        stdout,
        stderr,
        services: createServices({
          platform: "win32",
          agentHookSettings: async () => ({ shellSessionInjection: "all-shell" }),
        }),
      });

      expect(stderr.value).toBe("");
      const command = (JSON.parse(stdout.value) as { overwrite: { CommandLine: string } }).overwrite
        .CommandLine;
      const child = Bun.spawn(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command],
        {
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [output, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        child.exited,
      ]);
      expect(output.trim()).toBe("agy/parent'one");
      expect(exitCode).toBe(23);
    },
  );

  test("SessionStart for Main with missing or invalid conversationId skips autoUpdate poll", async () => {
    let polled = false;
    for (const conversationId of [undefined, "../bad"]) {
      const stdout = new MemoryWriter();
      const stderr = new MemoryWriter();
      // eslint-disable-next-line no-await-in-loop -- Distinct SessionStart invocations verify each identity form.
      await invokeHook("agy", {
        stdin: input({
          hookEventName: "SessionStart",
          ...(conversationId === undefined ? {} : { conversationId }),
        }),
        stdout,
        stderr,
        services: createServices({
          autoUpdate: {
            async poll() {
              polled = true;
              return "should not poll";
            },
          },
        }),
      });
      expect(stderr.value).toBe("");
      const response = JSON.parse(stdout.value);
      expect(response.injectSteps).toHaveLength(1);
      expect(response.injectSteps[0].systemMessage.systemMessage).toContain("agentic-coding");
    }
    expect(polled).toBe(false);
  });

  test("SessionStart for subagent preserves hints when opt-in Catalog Store read fails", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();

    const exitCode = await invokeHook("agy", {
      stdin: input({
        hookEventName: "SessionStart",
        conversationId: "sub-conv-6",
        rootConversationId: "main-conv-1",
      }),
      stdout,
      stderr,
      services: createServices({
        subagentPackCatalog: async () => true,
        list: {
          async listPackDetails() {
            throw new Error("store unreadable");
          },
        },
        practiceHints: {
          async readRecentHints() {
            return [
              {
                id: "agentic-coding.planning.scope",
                digest: "sha256:ddd",
                title: "Scope Control",
              },
            ];
          },
        },
      }),
    });

    expect(exitCode).toBe(0);
    expect(stderr.value).toBe("");
    const response = JSON.parse(stdout.value);
    expect(response.injectSteps).toHaveLength(1);
    expect(response.injectSteps[0].systemMessage.systemMessage).toContain(
      "agentic-coding.planning.scope",
    );
  });

  test("SessionStart for subagent with invalid rootConversationId skips hints", async () => {
    let hintsCalled = false;
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();

    await invokeHook("agy", {
      stdin: input({
        hookEventName: "SessionStart",
        conversationId: "sub-conv-7",
        rootConversationId: "../escape",
      }),
      stdout,
      stderr,
      services: createServices({
        practiceHints: {
          async readRecentHints() {
            hintsCalled = true;
            return [];
          },
        },
      }),
    });

    expect(hintsCalled).toBe(false);
    expect(stderr.value).toBe("");
    expect(stdout.value).toBe("{}\n");
  });

  test("PreToolUse skips rewrite silently for invalid session or missing CommandLine and never polls updates", async () => {
    let polled = false;
    const cases: Record<string, unknown>[] = [
      {
        hookEventName: "PreToolUse",
        conversationId: "../escape",
        toolCall: { id: "c1", name: "run_command", args: { CommandLine: "lore get x" } },
      },
      {
        hookEventName: "PreToolUse",
        conversationId: "main-conv-1",
        toolCall: { id: "c2", name: "run_command", args: { CommandLine: 123 } },
      },
      {
        hookEventName: "PreToolUse",
        conversationId: "main-conv-1",
        toolCall: { id: "c3", name: "run_command", args: {} },
      },
    ];
    for (const payload of cases) {
      const stdout = new MemoryWriter();
      const stderr = new MemoryWriter();
      // eslint-disable-next-line no-await-in-loop -- Each malformed PreToolUse payload is an independent invocation.
      await invokeHook("agy", {
        stdin: input(payload),
        stdout,
        stderr,
        services: createServices({
          autoUpdate: {
            async poll() {
              polled = true;
              return "should not poll";
            },
          },
        }),
      });
      expect(stderr.value).toBe("");
      expect(stdout.value).toBe('{"decision":"allow"}\n');
    }
    expect(polled).toBe(false);
  });

  test("PreToolUse and malformed JSON degrade to decision allow so AGY never denies the tool", async () => {
    const configStdout = new MemoryWriter();
    const configStderr = new MemoryWriter();
    await invokeHook("agy", {
      stdin: input({
        hookEventName: "PreToolUse",
        conversationId: "main-conv-1",
        toolCall: {
          id: "call_6",
          name: "run_command",
          args: { CommandLine: "lore get practice.id" },
        },
      }),
      stdout: configStdout,
      stderr: configStderr,
      services: createServices({
        agentHookSettings: async () => {
          throw new ConfigError();
        },
      }),
    });
    expect(configStdout.value).toBe('{"decision":"allow"}\n');
    expect(configStderr.value).toContain("lore hook agy degraded:");

    const malformedStdout = new MemoryWriter();
    const malformedStderr = new MemoryWriter();
    await invokeHook("agy", {
      stdin: input("{"),
      stdout: malformedStdout,
      stderr: malformedStderr,
      services: createServices(),
    });
    expect(malformedStdout.value).toBe('{"decision":"allow"}\n');
    expect(malformedStderr.value).toContain("lore hook agy degraded:");
  });

  test("PreInvocation recovers Main Catalog and read hints on a new CHECKPOINT and commits cursor first", async () => {
    const callOrder: string[] = [];
    const committed: unknown[] = [];
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();

    await invokeHook("agy", {
      stdin: input({
        hookEventName: "PreInvocation",
        conversationId: "main-conv-1",
        rootConversationId: "main-conv-1",
        transcriptPath: "/tmp/transcript_full.jsonl",
      }),
      stdout,
      stderr,
      services: createServices({
        practiceHints: {
          async readRecentHints(hostKey, sessionId) {
            callOrder.push(`hints:${hostKey}:${sessionId}`);
            return [
              {
                id: "engineering.idempotency",
                digest: "d1",
                title: "Keep retries idempotent",
                appliesWhen: "When handling retried writes",
              },
            ];
          },
        },
        agyCompactTracker: {
          async check(session, transcriptPath) {
            callOrder.push(`check:${session.sessionId}:${transcriptPath}`);
            return {
              needsRecovery: true,
              nextCursor: { offset: 512, lastCheckpointStep: 18 },
            };
          },
          async commit(session, cursor) {
            callOrder.push(`commit:${session.sessionId}:${cursor.lastCheckpointStep}`);
            committed.push(cursor);
          },
        },
      }),
    });

    expect(stderr.value).toBe("");
    const response = JSON.parse(stdout.value) as {
      injectSteps: [{ systemMessage: { systemMessage: string } }];
    };
    expect(response.injectSteps).toHaveLength(1);
    const message = response.injectSteps[0].systemMessage.systemMessage;
    expect(message).toContain("Lorelum Installed Pack Catalog");
    expect(message).toContain("engineering.idempotency");
    expect(Buffer.byteLength(message, "utf8")).toBeLessThanOrEqual(22_002);
    expect(committed).toEqual([{ offset: 512, lastCheckpointStep: 18 }]);
    expect(callOrder).toEqual([
      "check:main-conv-1:/tmp/transcript_full.jsonl",
      "hints:agy:main-conv-1",
      "commit:main-conv-1:18",
    ]);
  });

  test("PreInvocation skips subagents, missing transcriptPath, invalid sessionId, and no-checkpoint turns", async () => {
    let checked = false;
    const tracker = {
      async check() {
        checked = true;
        return { needsRecovery: false };
      },
      async commit() {
        throw new Error("should not commit");
      },
    };
    const skipCases = [
      {
        hookEventName: "PreInvocation",
        conversationId: "sub-conv-1",
        rootConversationId: "main-conv-1",
        transcriptPath: "/tmp/transcript_full.jsonl",
      },
      {
        hookEventName: "PreInvocation",
        conversationId: "main-conv-1",
        rootConversationId: "main-conv-1",
      },
      {
        hookEventName: "PreInvocation",
        conversationId: "../escape",
        rootConversationId: "../escape",
        transcriptPath: "/tmp/transcript_full.jsonl",
      },
    ];
    for (const payload of skipCases) {
      const stdout = new MemoryWriter();
      const stderr = new MemoryWriter();
      // eslint-disable-next-line no-await-in-loop -- Each PreInvocation payload is independent.
      await invokeHook("agy", {
        stdin: input(payload),
        stdout,
        stderr,
        services: createServices({ agyCompactTracker: tracker }),
      });
      expect(stderr.value).toBe("");
      expect(stdout.value).toBe("{}\n");
    }
    expect(checked).toBe(false);

    const noCheckpointStdout = new MemoryWriter();
    const noCheckpointStderr = new MemoryWriter();
    await invokeHook("agy", {
      stdin: input({
        hookEventName: "PreInvocation",
        conversationId: "main-conv-1",
        rootConversationId: "main-conv-1",
        transcriptPath: "/tmp/transcript_full.jsonl",
      }),
      stdout: noCheckpointStdout,
      stderr: noCheckpointStderr,
      services: createServices({ agyCompactTracker: tracker }),
    });
    expect(checked).toBe(true);
    expect(noCheckpointStderr.value).toBe("");
    expect(noCheckpointStdout.value).toBe("{}\n");
  });

  test("PreInvocation preserves Catalog when Backend fails, does not commit on Catalog failure, and degrades to {} on commit failure", async () => {
    const committed: unknown[] = [];
    const backendFailStdout = new MemoryWriter();
    const backendFailStderr = new MemoryWriter();
    await invokeHook("agy", {
      stdin: input({
        hookEventName: "PreInvocation",
        conversationId: "main-conv-1",
        transcriptPath: "/tmp/transcript_full.jsonl",
      }),
      stdout: backendFailStdout,
      stderr: backendFailStderr,
      services: createServices({
        practiceHints: {
          async readRecentHints() {
            throw new Error("Backend offline");
          },
        },
        agyCompactTracker: {
          async check() {
            return { needsRecovery: true, nextCursor: { offset: 200, lastCheckpointStep: 9 } };
          },
          async commit(_session, cursor) {
            committed.push(cursor);
          },
        },
      }),
    });
    expect(backendFailStderr.value).toBe("");
    expect(backendFailStdout.value).toContain("Lorelum Installed Pack Catalog");
    expect(committed).toEqual([{ offset: 200, lastCheckpointStep: 9 }]);

    let commitCalledOnCatalogError = false;
    const catalogFailStdout = new MemoryWriter();
    const catalogFailStderr = new MemoryWriter();
    await invokeHook("agy", {
      stdin: input({
        hookEventName: "PreInvocation",
        conversationId: "main-conv-1",
        transcriptPath: "/tmp/transcript_full.jsonl",
      }),
      stdout: catalogFailStdout,
      stderr: catalogFailStderr,
      services: createServices({
        list: {
          async listPackDetails() {
            throw new Error("Store unreadable");
          },
        },
        agyCompactTracker: {
          async check() {
            return { needsRecovery: true, nextCursor: { offset: 300, lastCheckpointStep: 10 } };
          },
          async commit() {
            commitCalledOnCatalogError = true;
          },
        },
      }),
    });
    expect(commitCalledOnCatalogError).toBe(false);
    expect(catalogFailStdout.value).toBe("{}\n");
    expect(catalogFailStderr.value).toContain("lore hook agy degraded:");

    const commitFailStdout = new MemoryWriter();
    const commitFailStderr = new MemoryWriter();
    await invokeHook("agy", {
      stdin: input({
        hookEventName: "PreInvocation",
        conversationId: "main-conv-1",
        transcriptPath: "/tmp/transcript_full.jsonl",
      }),
      stdout: commitFailStdout,
      stderr: commitFailStderr,
      services: createServices({
        agyCompactTracker: {
          async check() {
            return { needsRecovery: true, nextCursor: { offset: 400, lastCheckpointStep: 11 } };
          },
          async commit() {
            throw new Error("EACCES: read-only session directory");
          },
        },
      }),
    });
    expect(commitFailStdout.value).toBe("{}\n");
    expect(commitFailStderr.value).toContain("lore hook agy degraded:");
  });
});
