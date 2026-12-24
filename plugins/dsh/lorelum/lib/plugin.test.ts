import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { registerLorelumContext } from "./context.js";
import {
  bridgeCommand,
  createBridgeExecutor,
  parseBridgeResponse,
  redactDiagnosticText,
  resolveWindowsLoreBinary,
} from "./bridge.js";
import { createSkillProvider, SKILL_DIRECTORY, splitSkillDocument } from "./skill.js";

type Request = Record<string, unknown>;
type Agent = { session: { header: { id: string; cwd?: string; origin?: string } } };
type AssembledContext = { name: string; text: string; interpolate?: boolean };

function fakeHost(
  options: {
    root?: (agent: Agent) => Agent;
    workingDirectory?: (session: Agent["session"]) => string;
    warnThrows?: boolean;
  } = {},
) {
  type Listener = (...args: never[]) => unknown;
  const listeners = new Map<string, Listener>();
  const disposers: Array<() => void> = [];
  const warnings: string[] = [];
  let provider: ((context: { agent?: Agent }) => string) | undefined;
  const ctx = {
    logger: {
      warn(message: string) {
        warnings.push(message);
        if (options.warnThrows) throw new Error("logger unavailable");
      },
    },
    effect(setup: () => () => void) {
      disposers.push(setup());
    },
    systemPrompt: {
      getContextOrder: () => 220,
      context(definition: { text: (context: { agent?: Agent }) => string }) {
        provider = definition.text;
      },
    },
    get(name: string) {
      if (name === "subagents" && options.root) return { rootOf: options.root };
      if (name === "workingDirectory" && options.workingDirectory) {
        return { get: options.workingDirectory };
      }
      return undefined;
    },
    on(event: string, listener: Listener) {
      listeners.set(event, listener);
    },
  };
  return {
    ctx,
    warnings,
    text: (agent: Agent) => provider!({ agent }),
    assemble: async (
      agent?: Agent,
      assembleOptions: { signal?: AbortSignal; suppressed?: boolean } = {},
    ) => {
      // Mirror dsh-system-prompt: context providers evaluate BEFORE the assemble waterfall runs.
      const contexts: AssembledContext[] = assembleOptions.suppressed
        ? []
        : [{ name: "lorelum:context", text: provider!({ agent }), interpolate: false }];
      const presentation = { contexts };
      return (listeners.get("system-prompt/assemble") as (...args: unknown[]) => Promise<unknown>)(
        presentation,
        { agent, ...(assembleOptions.signal ? { signal: assembleOptions.signal } : {}) },
        async () => presentation,
      ) as Promise<{ contexts: AssembledContext[] }>;
    },
    compacted: (agent: Agent, error?: string) =>
      (listeners.get("session/event") as (...args: unknown[]) => void)(agent.session, {
        type: "compaction/end",
        data: error ? { error } : {},
      }),
    dispose: (agent: Agent) =>
      (listeners.get("agent/disposed") as (...args: unknown[]) => void)({ agent }),
    teardown: () => {
      for (const dispose of disposers) dispose();
    },
  };
}

function executor(respond: (request: Request, cwd: string) => unknown) {
  const requests: Request[] = [];
  const cwds: string[] = [];
  return {
    requests,
    cwds,
    execute: async ({ request, cwd }: { request: Request; cwd: string }) => {
      requests.push(request);
      cwds.push(cwd);
      const response = respond(request, cwd);
      return response instanceof Error
        ? { stdout: "{}\n", stderr: response.message, code: 0 }
        : { stdout: `${JSON.stringify(response)}\n`, code: 0 };
    },
  };
}

function fakeChild() {
  const child = Object.assign(new EventEmitter(), {
    pid: 4242,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    killed: false,
    kill() {
      child.killed = true;
      return true;
    },
  });
  return child;
}

const main: Agent = { session: { header: { id: "session-main", cwd: "/repo" } } };
const child: Agent = { session: { header: { id: "session-child", origin: "subagent" } } };

describe("dsh session context", () => {
  test("a main session loads the Catalog once and populates the first assembly directly", async () => {
    const host = fakeHost();
    const cli = executor(() => ({ additionalContext: "CATALOG", updateNotice: "UPDATE" }));
    registerLorelumContext(host.ctx, cli.execute as never);
    const first = await host.assemble(main);
    expect(first.contexts[0]?.text).toBe("UPDATE\n\nCATALOG");
    await host.assemble(main);
    expect(cli.requests).toEqual([
      { event: "catalog", agentKind: "main", sessionId: "session-main", checkUpdates: true },
    ]);
    expect(host.text(main)).toBe("UPDATE\n\nCATALOG");
  });

  test("respects suppressed runtime context without forcing an entry into assembly.contexts", async () => {
    const host = fakeHost();
    const cli = executor(() => ({ additionalContext: "CATALOG" }));
    registerLorelumContext(host.ctx, cli.execute as never);
    const result = await host.assemble(main, { suppressed: true });
    expect(result.contexts).toEqual([]);
  });

  test("prefers dynamic workingDirectory over the creation-time header cwd", async () => {
    const host = fakeHost({ workingDirectory: () => "/moved/workspace" });
    const cli = executor(() => ({ additionalContext: "CATALOG" }));
    registerLorelumContext(host.ctx, cli.execute as never);
    await host.assemble(main);
    expect(cli.cwds).toEqual(["/moved/workspace"]);
  });

  test("a committed main compaction refreshes the Catalog and recovers own candidates", async () => {
    const host = fakeHost();
    const cli = executor((request) =>
      request.event === "catalog"
        ? { additionalContext: "CATALOG" }
        : { additionalContext: "HINTS" },
    );
    registerLorelumContext(host.ctx, cli.execute as never);
    await host.assemble(main);
    host.compacted(main, "summary failed");
    await host.assemble(main);
    expect(cli.requests).toHaveLength(1);
    host.compacted(main);
    const afterCompact = await host.assemble(main);
    expect(cli.requests.slice(1)).toEqual([
      { event: "catalog", agentKind: "main" },
      { event: "read-hints", sessionId: "session-main" },
    ]);
    expect(afterCompact.contexts[0]?.text).toBe("CATALOG\n\nHINTS");
  });

  test("a failed compaction refresh keeps the Catalog the session already had", async () => {
    const host = fakeHost();
    let fail = false;
    const cli = executor((request) =>
      fail
        ? new Error("Store unavailable")
        : request.event === "catalog"
          ? { additionalContext: "CATALOG" }
          : {},
    );
    registerLorelumContext(host.ctx, cli.execute as never);
    await host.assemble(main);
    fail = true;
    host.compacted(main);
    await host.assemble(main);
    expect(host.text(main)).toBe("CATALOG");
  });

  test("a subagent gets originating-main candidates and no Catalog by default", async () => {
    const host = fakeHost({ root: () => main });
    const cli = executor((request) =>
      request.event === "catalog" ? {} : { additionalContext: "HINTS" },
    );
    registerLorelumContext(host.ctx, cli.execute as never);
    const first = await host.assemble(child);
    expect(cli.requests).toEqual([
      { event: "catalog", agentKind: "sub" },
      { event: "read-hints", sessionId: "session-main" },
    ]);
    expect(first.contexts[0]?.text).toBe("HINTS");
    expect(host.warnings).toEqual([]);
    host.compacted(child);
    await host.assemble(child);
    expect(cli.requests).toHaveLength(2);
  });

  test("without a resolvable root a subagent does not guess candidates", async () => {
    const host = fakeHost({
      root: () => {
        throw new Error("owner unavailable");
      },
    });
    const cli = executor(() => ({}));
    registerLorelumContext(host.ctx, cli.execute as never);
    await host.assemble(child);
    expect(cli.requests).toEqual([{ event: "catalog", agentKind: "sub" }]);
  });

  test("cancelling one concurrent assembly does not starve another waiting assembly", async () => {
    const host = fakeHost();
    let release!: () => void;
    let calls = 0;
    let aborted = false;
    const execute = ({ signal }: { signal: AbortSignal }) => {
      calls += 1;
      signal.addEventListener("abort", () => {
        aborted = true;
      });
      return new Promise((resolve) => {
        release = () => resolve({ stdout: '{"additionalContext":"CATALOG"}\n', code: 0 });
      });
    };
    registerLorelumContext(host.ctx, execute as never);
    const signalA = new AbortController();
    const signalB = new AbortController();
    const assemblyA = host.assemble(main, { signal: signalA.signal });
    const assemblyB = host.assemble(main, { signal: signalB.signal });
    signalA.abort();
    const resultA = await assemblyA;
    expect(resultA.contexts[0]?.text).toBe("");
    expect(aborted).toBe(false);

    release();
    const resultB = await assemblyB;
    expect(resultB.contexts[0]?.text).toBe("CATALOG");
    expect(calls).toBe(1);
    expect(aborted).toBe(false);
  });

  test("subagent Catalog degradation on stderr is diagnosed while normal disable stays silent", async () => {
    const host = fakeHost({ root: () => main });
    let degraded = false;
    const execute = async ({ request }: { request: Request }) => {
      if (request.event === "read-hints") return { stdout: "{}\n", code: 0 };
      return degraded
        ? { stdout: "{}\n", stderr: "lore hook dsh degraded: Store unavailable", code: 0 }
        : { stdout: "{}\n", code: 0 };
    };
    registerLorelumContext(host.ctx, execute as never);
    await host.assemble(child);
    expect(host.warnings).toEqual([]);

    degraded = true;
    const child2: Agent = { session: { header: { id: "session-child-2", origin: "subagent" } } };
    await host.assemble(child2);
    expect(host.warnings).toHaveLength(1);
    expect(host.warnings[0]).toContain("Store unavailable");
  });

  test("a turn abort cancels in-flight CLI work and leaves the session ready to retry next turn", async () => {
    const host = fakeHost();
    let aborted = false;
    let attempts = 0;
    const execute = ({ signal }: { signal: AbortSignal }) => {
      attempts += 1;
      if (attempts === 1) {
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("Lorelum bridge cancelled"));
          });
        });
      }
      return Promise.resolve({ stdout: '{"additionalContext":"CATALOG"}\n', code: 0 });
    };
    registerLorelumContext(host.ctx, execute as never);
    const turn = new AbortController();
    const pending = host.assemble(main, { signal: turn.signal });
    turn.abort();
    const cancelled = await pending;
    expect(aborted).toBe(true);
    expect(cancelled.contexts[0]?.text).toBe("");
    expect(host.warnings).toEqual([]);

    const retried = await host.assemble(main);
    expect(retried.contexts[0]?.text).toBe("CATALOG");
    expect(attempts).toBe(2);
  });

  test("plugin disposal via ctx.effect aborts in-flight CLI work and blocks late loads", async () => {
    const host = fakeHost();
    let aborted = false;
    let calls = 0;
    const execute = ({ signal }: { signal: AbortSignal }) => {
      calls += 1;
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          aborted = true;
          reject(new Error("Lorelum bridge cancelled"));
        });
      });
    };
    registerLorelumContext(host.ctx, execute as never);
    const pending = host.assemble(main);
    host.teardown();
    await pending;
    expect(aborted).toBe(true);
    expect(host.text(main)).toBe("");
    await host.assemble(main);
    expect(calls).toBe(1);
  });

  test("diagnoses once per outage, redacts Bearer tokens, survives logger errors, and resets after recovery", async () => {
    const host = fakeHost({ warnThrows: true });
    let shouldFail = true;
    const execute = async () => {
      if (shouldFail) throw new Error("Authorization: Bearer secret-token-123");
      return { stdout: '{"additionalContext":"CATALOG"}\n', code: 0 };
    };
    registerLorelumContext(host.ctx, execute as never);
    await host.assemble(main);
    await host.assemble(main);
    const other: Agent = { session: { header: { id: "session-other" } } };
    await host.assemble(other);
    expect(host.warnings).toHaveLength(1);
    expect(host.warnings[0]).toContain("[redacted]");
    expect(host.warnings[0]).not.toContain("secret-token-123");

    shouldFail = false;
    const third: Agent = { session: { header: { id: "session-third" } } };
    const recovered = await host.assemble(third);
    expect(recovered.contexts[0]?.text).toBe("CATALOG");

    shouldFail = true;
    const fourth: Agent = { session: { header: { id: "session-fourth" } } };
    await host.assemble(fourth);
    expect(host.warnings).toHaveLength(2);
  });

  test("a disposed session drops a late result", async () => {
    const host = fakeHost();
    let release!: () => void;
    const execute = () =>
      new Promise((resolve) => {
        release = () => resolve({ stdout: '{"additionalContext":"LATE"}\n', code: 0 });
      });
    registerLorelumContext(host.ctx, execute as never);
    const pending = host.assemble(main);
    host.dispose(main);
    release();
    await pending;
    expect(host.text(main)).toBe("");
  });

  test("assemblies without an agent contribute nothing and run no CLI", async () => {
    const host = fakeHost();
    const cli = executor(() => ({ additionalContext: "CATALOG" }));
    registerLorelumContext(host.ctx, cli.execute as never);
    const result = await host.assemble(undefined);
    expect(result.contexts[0]?.text).toBe("");
    expect(host.text(undefined as never)).toBe("");
    expect(cli.requests).toEqual([]);
  });
});

describe("dsh bridge process", () => {
  test("Windows resolves lore.exe directly from absolute PATH and ignores relative entries", () => {
    const existing = new Set([
      "E:\\lorelum\\dist\\release\\win32-x64\\lore.exe",
      "C:\\Users\\HP\\AppData\\Local\\Lorelum\\bin\\lore.cmd",
      "lore.cmd",
      ".\\lore.cmd",
    ]);
    const isFile = (path: string) => existing.has(path);
    const pathEnv =
      ";.;relative\\bin;E:\\lorelum\\dist\\release\\win32-x64;C:\\Users\\HP\\AppData\\Local\\Lorelum\\bin";

    expect(resolveWindowsLoreBinary(pathEnv, isFile)).toEqual({
      kind: "exe",
      path: "E:\\lorelum\\dist\\release\\win32-x64\\lore.exe",
    });
    expect(bridgeCommand("win32", { systemRoot: "C:\\Windows", pathEnv, isFile })).toEqual({
      command: "E:\\lorelum\\dist\\release\\win32-x64\\lore.exe",
      args: ["hook", "dsh"],
      windowsVerbatimArguments: false,
      usesCmd: false,
    });

    // When only a trusted lore.cmd exists, invoke it by quoted absolute path through cmd.exe.
    const cmdOnlyPath = ";.;C:\\Users\\HP\\AppData\\Local\\Lorelum\\bin";
    expect(
      bridgeCommand("win32", { systemRoot: "C:\\Windows", pathEnv: cmdOnlyPath, isFile }),
    ).toEqual({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: [
        "/d",
        "/s",
        "/c",
        '""C:\\Users\\HP\\AppData\\Local\\Lorelum\\bin\\lore.cmd" hook dsh"',
      ],
      windowsVerbatimArguments: true,
      usesCmd: true,
    });

    // A workspace-only lore.cmd with no trusted PATH entry is never executed.
    expect(
      bridgeCommand("win32", { systemRoot: "C:\\Windows", pathEnv: ";.", isFile }),
    ).toBeUndefined();
    expect(bridgeCommand("linux")?.args).toEqual(["hook", "dsh"]);
  });

  test("rejects immediately on Windows when no trusted CLI exists on PATH", async () => {
    let spawned = false;
    const execute = createBridgeExecutor({
      platform: "win32",
      pathEnv: ".;relative\\dir",
      isFile: () => true,
      spawn: () => {
        spawned = true;
        return fakeChild() as never;
      },
    });
    await expect(
      execute({
        cwd: "C:\\untrusted-repo",
        signal: new AbortController().signal,
        request: { event: "catalog", agentKind: "main" },
      }),
    ).rejects.toThrow("Lorelum CLI not found on PATH");
    expect(spawned).toBe(false);
  });

  test("accepts exactly one JSON object line and never leaks raw stdout or secrets in errors", () => {
    expect(parseBridgeResponse({ stdout: '{"additionalContext":"x"}\n', code: 0 })).toEqual({
      additionalContext: "x",
    });
    expect(() => parseBridgeResponse({ stdout: "{}\n{}\n", code: 0 })).toThrow(
      "Invalid bridge response",
    );
    expect(() => parseBridgeResponse({ stdout: "[]", code: 0 })).toThrow("Invalid bridge response");
    try {
      parseBridgeResponse({ stdout: "api_key=TOP_SECRET_VALUE", code: 0 });
      throw new Error("expected failure");
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe("Invalid bridge response");
      expect((error as Error).message).not.toContain("TOP_SECRET_VALUE");
    }
    expect(() =>
      parseBridgeResponse({
        stdout: "",
        stderr: "lore hook dsh degraded: token=SECRET123 https://user:pass@example.com/x",
        code: 2,
      }),
    ).toThrow("token=[redacted] https://[redacted]@example.com/x");
    expect(redactDiagnosticText("api_key=abc123 Bearer xyz")).toBe(
      "api_key=[redacted] Bearer [redacted]",
    );
  });

  test("cancellation during launch terminates the child without writing stdin", async () => {
    const proc = fakeChild();
    const controller = new AbortController();
    const execute = createBridgeExecutor({
      platform: "linux",
      spawn: () => {
        controller.abort();
        return proc as never;
      },
    });
    await expect(
      execute({
        cwd: "/repo",
        signal: controller.signal,
        request: { event: "catalog", agentKind: "main" },
      }),
    ).rejects.toThrow("cancelled");
    expect(proc.killed).toBe(true);
  });

  test("bounds captured stdout and kills an oversized response", async () => {
    const proc = fakeChild();
    const execute = createBridgeExecutor({
      platform: "linux",
      spawn: () => proc as never,
    });
    const pending = execute({
      cwd: "/repo",
      signal: new AbortController().signal,
      request: { event: "catalog", agentKind: "main" },
    });
    proc.stdout.write("x".repeat(70_000));
    await expect(pending).rejects.toThrow("output budget");
    expect(proc.killed).toBe(true);
  });
});

describe("dsh packaged Skill", () => {
  test("serves the generated Skill with its directory as the resource base", async () => {
    const provider = createSkillProvider();
    const [candidate] = await provider.list();
    expect(candidate).toMatchObject({
      name: "lorelum",
      source: "bundled",
      rank: 600,
      resourceBase: { kind: "directory", path: SKILL_DIRECTORY },
    });
    expect(candidate!.description).toContain("Lorelum Pack Catalog");
    const definition = await provider.get();
    expect(definition.content).toStartWith("<!-- Generated");
    expect(definition.content).toContain("references/semantic-query-recovery.md");
  });

  test("rejects a document without a description", () => {
    expect(() => splitSkillDocument("---\nname: lorelum\n---\nbody")).toThrow("description");
  });
});
