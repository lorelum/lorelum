import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readManagedLogs } from "@lorelum/log";
import { run } from "../main.js";
import { commandRegistry, type CommandDefinition } from "../registry.js";
import { frameworkErrorCodes } from "../runtime/errors.js";
import { protocolResponseSchema } from "../output/protocol.js";
import { validateProtocolSchema } from "../output/protocol-schema.test-helper.js";

class MemoryWriter {
  value = "";

  write(message: string): void {
    this.value += message;
  }
}

const mainPath = new URL("../main.ts", import.meta.url).pathname;

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function lineCount(text: string): number {
  if (text.length === 0) return 0;
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

async function runCliProcess(
  args: readonly string[],
  home: string,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const child = Bun.spawn([process.execPath, mainPath, ...args], {
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_DATA_HOME: join(home, ".local", "share"),
      XDG_CACHE_HOME: join(home, ".cache"),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

test("root Help (--help, -h, bare lore) is compact, runnable, grouped, and within budget", async () => {
  const outputs = await Promise.all(
    [["--help"], ["-h"], []].map(async (args) => {
      const stdout = new MemoryWriter();
      const stderr = new MemoryWriter();
      expect(await run(args, { stdout, stderr })).toBe(0);
      expect(stderr.value).toBe("");
      return stdout.value;
    }),
  );
  expect(outputs[1]).toBe(outputs[0]);
  expect(outputs[2]).toBe(outputs[0]);

  const root = outputs[0]!;
  expect(utf8Bytes(root)).toBeLessThanOrEqual(2048);
  expect(lineCount(root)).toBeLessThanOrEqual(45);
  expect(root).toContain("Start here:");
  expect(root).toContain("Knowledge:");
  expect(root).toContain("Diagnose:");
  expect(root).toContain("Advanced:");
  expect(root).toContain("pack install");
  expect(root).toContain("pack list");
  expect(root).toContain("context status");
  expect(root).toContain("feedback draft");
  expect(root).toContain("i18n sync");
  expect(root).toContain("lore pack install agentic-coding");
  expect(root).toContain('lore query "How should I report an engineering conclusion?"');
  expect(root).toContain("lore get agentic-coding.delivery.lead-with-engineering-conclusion");
  expect(root).toContain("https://lorelum.com/en/docs/cli.md");
  expect(root).not.toContain("pack.list");
  expect(root).not.toContain("reminder dismiss");
  expect(root).not.toContain("resultSchema");
  expect(root).not.toContain("Complete command contract:");
});

test("group Help lists direct children only, allows diagnostic flags, and stays within budget", async () => {
  const packOut = new MemoryWriter();
  expect(await run(["pack", "--help"], { stdout: packOut })).toBe(0);
  expect(utf8Bytes(packOut.value)).toBeLessThanOrEqual(2048);
  expect(lineCount(packOut.value)).toBeLessThanOrEqual(45);
  expect(packOut.value).toContain("Usage: lore pack <command> [options]");
  expect(packOut.value).toContain("install");
  expect(packOut.value).toContain("list");
  expect(packOut.value).toContain("outdated");
  expect(packOut.value).toContain("update");
  expect(packOut.value).toContain("remove");
  expect(packOut.value).not.toContain("--details");
  expect(packOut.value).not.toContain("resultSchema");

  const debugPackOut = new MemoryWriter();
  const debugPackErr = new MemoryWriter();
  expect(
    await run(["--log-level=info", "pack", "-h"], { stdout: debugPackOut, stderr: debugPackErr }),
  ).toBe(0);
  expect(debugPackOut.value).toBe(packOut.value);
  expect(debugPackErr.value).toContain("cli.command.completed");

  const backendOut = new MemoryWriter();
  expect(await run(["backend", "--help"], { stdout: backendOut })).toBe(0);
  expect(backendOut.value).toContain("lease <command>");
  expect(backendOut.value).not.toContain("--ttl-ms");

  const leaseOut = new MemoryWriter();
  expect(await run(["backend", "lease", "--help"], { stdout: leaseOut })).toBe(0);
  expect(leaseOut.value).toContain("Usage: lore backend lease <command> [options]");
  expect(leaseOut.value).toContain("acquire");
  expect(leaseOut.value).toContain("renew");
  expect(leaseOut.value).toContain("release");

  const reminderOut = new MemoryWriter();
  expect(await run(["reminder", "--help"], { stdout: reminderOut })).toBe(0);
  expect(reminderOut.value).toContain("dismiss");
});

test("leaf Help shows command-specific facts, accurate context options, and stays within budget", async () => {
  const queryOut = new MemoryWriter();
  expect(await run(["query", "--help"], { stdout: queryOut })).toBe(0);
  expect(utf8Bytes(queryOut.value)).toBeLessThanOrEqual(2048);
  expect(lineCount(queryOut.value)).toBeLessThanOrEqual(45);
  expect(queryOut.value).toContain("Usage: lore query <text> [options]");
  expect(queryOut.value).toContain("4,096 Unicode code points");
  expect(queryOut.value).toContain("--top-k <n>");
  expect(queryOut.value).toContain("1–50 (default: 5)");
  expect(queryOut.value).toContain("uses query.maxWaitMs if omitted (built-in default: 3000)");
  expect(queryOut.value).toContain("cannot combine with --min-coverage-percent");
  expect(queryOut.value).toContain("--store-root <path>");
  expect(queryOut.value).toContain("--project-root <path>");
  expect(queryOut.value).toContain("--cache-root <path>");
  expect(queryOut.value).toContain("Contract: lore describe query --json");
  expect(queryOut.value).not.toContain("resultSchema");
  expect(queryOut.value).not.toContain("errorCodes");

  const listOut = new MemoryWriter();
  expect(await run(["pack", "list", "--help"], { stdout: listOut })).toBe(0);
  expect(listOut.value).toContain("Usage: lore pack list [pack] [options]");
  expect(listOut.value).toContain("--store-root <path>");
  expect(listOut.value).toContain("Provide either a Pack name or --details, not both.");
  expect(listOut.value).not.toContain("--project-root");
  expect(listOut.value).not.toContain("--cache-root");

  await Promise.all(
    [
      ["backend", "start", "--help"],
      ["model", "status", "--help"],
      ["logs", "--help"],
    ].map(async (args) => {
      const out = new MemoryWriter();
      expect(await run(args, { stdout: out })).toBe(0);
      expect(out.value).not.toContain("--store-root");
    }),
  );
});

test("preserves complete JSON discovery equivalence and rejects group JSON Help", async () => {
  const describePackList = new MemoryWriter();
  const helpPackListJson = new MemoryWriter();
  expect(await run(["describe", "pack.list", "--json"], { stdout: describePackList })).toBe(0);
  expect(await run(["pack", "list", "--help", "--json"], { stdout: helpPackListJson })).toBe(0);
  const described = JSON.parse(describePackList.value);
  const helped = JSON.parse(helpPackListJson.value);
  expect(described.command).toBe("describe");
  expect(helped.command).toBe("describe");
  expect(helped.data).toEqual(described.data);

  const describeRoot = new MemoryWriter();
  const helpRootJson = new MemoryWriter();
  const bareRootJson = new MemoryWriter();
  expect(await run(["describe", "--json"], { stdout: describeRoot })).toBe(0);
  expect(await run(["--help", "--json"], { stdout: helpRootJson })).toBe(0);
  expect(await run(["--json"], { stdout: bareRootJson })).toBe(0);
  expect(JSON.parse(helpRootJson.value).data).toEqual(JSON.parse(describeRoot.value).data);
  expect(JSON.parse(bareRootJson.value).data).toEqual(JSON.parse(describeRoot.value).data);

  for (const [args, expectedHint] of [
    [["pack", "--help", "--json"], "lore pack --help"],
    [["backend", "lease", "--help", "--json"], "lore backend lease --help"],
  ] as const) {
    const groupJson = new MemoryWriter();
    const groupErr = new MemoryWriter();
    // eslint-disable-next-line no-await-in-loop
    expect(await run([...args], { stdout: groupJson, stderr: groupErr })).toBe(2);
    expect(groupErr.value).toBe("");
    const failure = JSON.parse(groupJson.value) as {
      ok: boolean;
      error: { code: string; message: string };
    };
    expect(failure.ok).toBe(false);
    expect(failure.error.code).toBe("usage.invalid");
    expect(failure.error.message).toContain(expectedHint);
    expect(failure.error.message).toContain("lore describe --json");
    expect(validateProtocolSchema(failure, protocolResponseSchema)).toEqual([]);
  }
});

test("rejects malformed paths, dotted shell syntax, and option-value Help tokens", async () => {
  const invalidCases: readonly (readonly string[])[] = [
    ["pack.list", "--help"],
    ["pak", "--help"],
    ["pack", "unknown", "--help"],
    ["pack", "--not-a-flag", "--help"],
    ["--help", "--version"],
    ["pack", "--help", "--log-level", "bogus"],
    ["query", "--help", "--log-level=bogus"],
    ["query", "--store-root", "--help"],
    ["query", "--not-a-flag", "--help"],
  ];

  for (const args of invalidCases) {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();
    // eslint-disable-next-line no-await-in-loop
    expect(await run([...args], { stdout, stderr })).toBe(2);
    expect(stdout.value).toBe("");
    expect(stderr.value).toContain("code: usage.invalid");
  }

  // `--help` after `--` is a literal positional argument, not Help.
  let capturedPositional = "";
  const probe: CommandDefinition = {
    name: "probe",
    summary: "Capture literal positional argument.",
    positionals: [{ name: "value", required: true }],
    options: [],
    resultSchema: { type: "object" },
    errorCodes: frameworkErrorCodes,
    exitCodes: [0, 2],
    handler: ({ positionals }) => {
      capturedPositional = positionals[0] ?? "";
      return { data: { value: capturedPositional } };
    },
  };
  const probeOut = new MemoryWriter();
  expect(
    await run(["probe", "--", "--help"], {
      registry: [...commandRegistry, probe],
      stdout: probeOut,
    }),
  ).toBe(0);
  expect(capturedPositional).toBe("--help");
  expect(probeOut.value).not.toContain("Usage: lore probe");

  // A trailing empty `--` preserves existing JSON Help discovery calls.
  const trailingDelimiter = new MemoryWriter();
  expect(await run(["query", "--help", "--json", "--"], { stdout: trailingDelimiter })).toBe(0);
  expect(JSON.parse(trailingDelimiter.value)).toMatchObject({
    command: "describe",
    ok: true,
    data: { name: "query" },
  });
});

test("automatically surfaces newly added public commands and siblings of curated leaves under Advanced", async () => {
  const custom: CommandDefinition = {
    name: "audit",
    summary: "Audit custom workspace rules.",
    positionals: [],
    options: [
      {
        longFlag: "--mode",
        description: "Audit mode.",
        helpHint: "fast skips deep checks",
        value: { name: "mode", required: true },
        optionRequired: false,
        defaultValue: "fast",
        values: ["fast", "deep"],
      },
    ],
    resultSchema: { type: "object" },
    errorCodes: frameworkErrorCodes,
    exitCodes: [0, 2],
    handler: () => ({ data: {} }),
  };
  const contextSibling: CommandDefinition = {
    name: "context.inspect",
    summary: "Inspect extra ProjectContext details.",
    positionals: [],
    options: [],
    resultSchema: { type: "object" },
    errorCodes: frameworkErrorCodes,
    exitCodes: [0, 2],
    handler: () => ({ data: {} }),
  };
  const registry = [...commandRegistry, custom, contextSibling];
  const rootOut = new MemoryWriter();
  expect(await run(["--help"], { registry, stdout: rootOut })).toBe(0);
  expect(rootOut.value).toContain("audit");
  expect(rootOut.value).toContain("Audit custom workspace rules");
  expect(rootOut.value).toContain("context <command>");

  const auditHelp = new MemoryWriter();
  expect(await run(["audit", "--help"], { registry, stdout: auditHelp })).toBe(0);
  expect(auditHelp.value).toContain("fast (default), deep; fast skips deep checks");
});

test("documents required invocation constraints and preserves logs --limit range in describe JSON", async () => {
  const registryAddHelp = new MemoryWriter();
  expect(await run(["registry", "add", "--help"], { stdout: registryAddHelp })).toBe(0);
  expect(registryAddHelp.value).toContain(
    "Provide either [locator] or --path <repository>, not both.",
  );

  const feedbackHelp = new MemoryWriter();
  expect(await run(["feedback", "draft", "--help"], { stdout: feedbackHelp })).toBe(0);
  expect(feedbackHelp.value).toContain(
    "--trace-id requires --kind; --input cannot combine with --include-logs.",
  );

  const logsDescribe = new MemoryWriter();
  expect(await run(["describe", "logs", "--json"], { stdout: logsDescribe })).toBe(0);
  expect(logsDescribe.value).toContain("(1-1000)");
});

test("runs offline with no Store, Backend, or network and skips disk log noise unless --debug is set", async () => {
  const home = await mkdtemp(join(tmpdir(), "lorelum-help-offline-"));
  try {
    for (const args of [[], ["--help"], ["pack", "--help"], ["query", "--help"]]) {
      // eslint-disable-next-line no-await-in-loop
      const result = await runCliProcess(args, home);
      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe("");
      expect(result.stdout).toContain("Usage: lore");
    }

    const beforeDebug = await readManagedLogs({
      rootDirectory: join(home, ".lorelum", "logs"),
      limit: 50,
    });
    expect(beforeDebug.records).toHaveLength(0);

    const debugHelp = await runCliProcess(["--debug", "--help"], home);
    expect(debugHelp.exitCode).toBe(0);
    const afterDebug = await readManagedLogs({
      rootDirectory: join(home, ".lorelum", "logs"),
      limit: 50,
    });
    const completed = afterDebug.records.filter(
      (record) => record.message === "cli.command.completed",
    );
    expect(completed).toHaveLength(1);
    expect(completed[0]?.context?.command).toBe("describe");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
