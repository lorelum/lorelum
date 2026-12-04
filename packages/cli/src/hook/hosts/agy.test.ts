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

  test("PreToolUse passes through non-lore run_command in default lore-only mode with decision allow", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();

    await invokeHook("agy", {
      stdin: input({
        hookEventName: "PreToolUse",
        conversationId: "main-conv-1",
        toolCall: {
          id: "call_2",
          name: "run_command",
          args: { CommandLine: "bun test" },
        },
      }),
      stdout,
      stderr,
      services: createServices({ platform: "linux" }),
    });

    expect(stderr.value).toBe("");
    expect(stdout.value).toBe('{"decision":"allow"}\n');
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

  test("PreToolUse skips rewrite conservatively on Windows in v1", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();

    await invokeHook("agy", {
      stdin: input({
        hookEventName: "PreToolUse",
        conversationId: "main-conv-1",
        toolCall: {
          id: "call_5",
          name: "run_command",
          args: { CommandLine: "lore get practice.id" },
        },
      }),
      stdout,
      stderr,
      services: createServices({ platform: "win32" }),
    });

    expect(stderr.value).toBe("");
    expect(stdout.value).toBe('{"decision":"allow"}\n');
  });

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
});
