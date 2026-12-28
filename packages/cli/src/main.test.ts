import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readManagedLogs } from "@lorelum/log";
import { PROTOCOL_VERSION } from "@lorelum/backend/protocol";
import { isInternalBackendDaemonLaunch, isInternalBackendServeInvocation, run } from "./main.js";
import {
  protocolResponseSchema,
  protocolVersion,
  toolVersion,
  type JsonSchema,
} from "./output/protocol.js";
import {
  validateJsonSchema,
  validateProtocolSchema,
} from "./output/protocol-schema.test-helper.js";
import { commandRegistry, describeCommand } from "./registry.js";
import { createCliUpdateCommand, type UpdateServices } from "./update/update-command.js";

class MemoryWriter {
  value = "";

  write(message: string): void {
    this.value += message;
  }
}

const nextCliVersion = `${Number(toolVersion.split(".")[0]) + 1}.0.0`;
const nextCliNotes = `https://github.com/lorelum/lorelum/releases/tag/v${nextCliVersion}`;

interface CliProcessResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

async function runCliProcess(
  arguments_: readonly string[],
  home: string,
): Promise<CliProcessResult> {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "main.ts"), ...arguments_], {
    env: { ...process.env, HOME: home, USERPROFILE: home },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, stdout, stderr };
}

test("recognizes only the exact private backend daemon invocation", () => {
  expect(isInternalBackendServeInvocation(["--internal-backend-serve"])).toBe(true);
  expect(isInternalBackendServeInvocation([])).toBe(false);
  expect(isInternalBackendServeInvocation(["--internal-backend-serve", "extra"])).toBe(false);
  expect(isInternalBackendServeInvocation(["backend", "start"])).toBe(false);
});

test("only a bound omp lookup reads stdin as one literal positional", async () => {
  const target = '--help 90% %PATH% "quoted" $HOME; $(echo sample)';
  const received: string[][] = [];
  const registry = commandRegistry.map((definition) =>
    definition.name === "query" || definition.name === "get"
      ? {
          ...definition,
          handler: async ({ positionals }: Parameters<typeof definition.handler>[0]) => {
            received.push([...positionals]);
            return { data: {} };
          },
        }
      : definition,
  );
  let reads = 0;
  const options = {
    registry,
    stdout: new MemoryWriter(),
    environment: { PI_TOOL_CALL_ID: "lookup" },
    stdin: {
      async text() {
        reads++;
        return target;
      },
    },
  };
  for (const action of ["query", "get"]) {
    expect(await run([action, "--json", "--omp-reminder-stdin"], options)).toBe(0);
    expect(await run([action, "ordinary", "--json"], options)).toBe(0);
  }
  expect(
    await run(["query", "--json", "--omp-reminder-stdin"], { ...options, environment: {} }),
  ).toBe(2);
  expect(reads).toBe(2);
  expect(received).toEqual([[target], ["ordinary"], [target], ["ordinary"]]);
});

test("CLI update reports a complete JSON result without invoking the installer", async () => {
  const stdout = new MemoryWriter();
  const stderr = new MemoryWriter();
  let installed = 0;
  const services: UpdateServices = {
    target: () => "darwin-arm64",
    findInstall: async () => undefined,
    list: async () => [
      {
        version: nextCliVersion,
        notesUrl: nextCliNotes,
      },
    ],
    install: async () => {
      installed++;
      return true;
    },
  };
  const registry = commandRegistry.map((definition) =>
    definition.name === "update" ? createCliUpdateCommand(services) : definition,
  );
  expect(await run(["update", "--json"], { registry, stdout, stderr })).toBe(0);
  const response = JSON.parse(stdout.value);
  expect(response).toMatchObject({
    command: "update",
    ok: true,
    data: { status: "available", canApply: false },
  });
  expect(response.data.installedVersion).toBeUndefined();
  expect(validateProtocolSchema(response, protocolResponseSchema)).toEqual([]);
  expect(validateJsonSchema(response.data, resultSchemaFor("update"))).toEqual([]);
  expect(stdout.value.trim().split("\n")).toHaveLength(1);
  expect(installed).toBe(0);
  expect(stderr.value).toBe("");
});

test("CLI update rejects an external installation before querying, while version and Pack remain separate", async () => {
  const stdout = new MemoryWriter();
  let queried = 0;
  const registry = commandRegistry.map((definition) =>
    definition.name === "update"
      ? createCliUpdateCommand({
          findInstall: async () => undefined,
          list: async () => {
            queried++;
            return [];
          },
        })
      : definition,
  );
  expect(await run(["update", "--apply", "--json"], { registry, stdout })).toBe(2);
  expect(JSON.parse(stdout.value)).toMatchObject({
    command: "update",
    ok: false,
    error: { code: "update.apply-unsupported" },
  });
  expect(queried).toBe(0);
  const version = new MemoryWriter();
  expect(await run(["--version"], { registry, stdout: version })).toBe(0);
  expect(queried).toBe(0);
  expect(commandRegistry.some((definition) => definition.name === "pack.update")).toBe(true);
});

test("CLI update applies only a newer version and verifies the new default entry", async () => {
  const stdout = new MemoryWriter();
  const progress = new MemoryWriter();
  const managed = {
    entry: "/default/bin/lore",
    executable: "/default/versions/old/lore",
    installer: "/default/versions/old/install.sh",
  };
  let calls = 0;
  const services: UpdateServices = {
    target: () => "darwin-arm64",
    findInstall: async () => managed,
    available: async () => true,
    list: async () => [
      {
        version: nextCliVersion,
        notesUrl: nextCliNotes,
      },
    ],
    install: async (_install, version) => {
      expect(version).toBe(nextCliVersion);
      calls++;
      return true;
    },
    entryVersion: async () => nextCliVersion,
    progress,
  };
  const registry = commandRegistry.map((definition) =>
    definition.name === "update" ? createCliUpdateCommand(services) : definition,
  );
  expect(await run(["update", "--apply", "--json"], { registry, stdout, stderr: progress })).toBe(
    0,
  );
  expect(JSON.parse(stdout.value)).toMatchObject({
    command: "update",
    ok: true,
    data: { status: "updated", currentVersion: toolVersion, installedVersion: nextCliVersion },
  });
  expect(calls).toBe(1);
  expect(progress.value).toContain("Installing Lorelum");
});

test("requires private lifecycle environment before entering the backend daemon", () => {
  const args = ["--internal-backend-serve"];
  expect(isInternalBackendDaemonLaunch(args, {})).toBe(false);
  expect(
    isInternalBackendDaemonLaunch(args, {
      LORELUM_BACKEND_DIRECTORY: "/tmp/lorelum",
      LORELUM_BACKEND_INSTANCE: "instance",
      LORELUM_BACKEND_PORT: "26186",
    }),
  ).toBe(true);
});

test("returns machine-readable root capability discovery when explicitly requested", async () => {
  const stdout = new MemoryWriter();
  const stderr = new MemoryWriter();

  expect(await run(["--json"], { stderr, stdout })).toBe(0);
  const response = JSON.parse(stdout.value);
  expect(response).toMatchObject({
    protocolVersion: 2,
    toolVersion,
    command: "describe",
    ok: true,
    data: {
      name: "lore",
      commands: [
        { name: "describe" },
        { name: "pack.install" },
        { name: "pack.update" },
        { name: "pack.outdated" },
        { name: "update" },
        { name: "registry.add" },
        { name: "registry.list" },
        { name: "registry.remove" },
        { name: "registry.set-default" },
        { name: "registry.packs" },
        { name: "reminder.dismiss" },
        { name: "hint.list" },
        { name: "hint.clear" },
        { name: "hint.drop" },
        { name: "hint.pin" },
        { name: "hint.unpin" },
        { name: "trigger.explain" },
        { name: "pack.remove" },
        { name: "get" },
        { name: "init" },
        { name: "context.status" },
        { name: "cache.status" },
        { name: "cache.prune" },
        { name: "logs" },
        { name: "feedback.draft" },
        { name: "query" },
        { name: "pack.list" },
        { name: "backend.start" },
        { name: "backend.status" },
        { name: "backend.stop" },
        { name: "backend.lease.acquire" },
        { name: "backend.lease.renew" },
        { name: "backend.lease.release" },
        { name: "model.load" },
        { name: "model.status" },
        { name: "model.unload" },
        { name: "index.status" },
        { name: "index.build" },
        { name: "index.rebuild" },
        { name: "index.operation" },
        { name: "format" },
        { name: "i18n.sync" },
        { name: "validate" },
      ],
    },
  });
  expect(stderr.value).toBe("");
  expect(validateProtocolSchema(response, protocolResponseSchema)).toEqual([]);
  expect(validateJsonSchema(response.data, resultSchemaFor("lore"))).toEqual([]);
  expect(
    validateJsonSchema({ ...response.data, commands: "describe" }, resultSchemaFor("lore")),
  ).not.toEqual([]);
});

test("returns command metadata through describe", async () => {
  const stdout = new MemoryWriter();

  expect(await run(["describe", "describe", "--json"], { stdout })).toBe(0);
  const response = JSON.parse(stdout.value);
  expect(response).toMatchObject({
    command: "describe",
    ok: true,
    data: {
      name: "describe",
      resultSchema: { oneOf: expect.any(Array) },
      errorCodes: ["usage.invalid", "runtime.unexpected"],
      exitCodes: [0, 2],
    },
  });
  expect(validateProtocolSchema(response, protocolResponseSchema)).toEqual([]);
  expect(validateJsonSchema(response.data, resultSchemaFor("describe"))).toEqual([]);
  expect(
    validateJsonSchema({ ...response.data, exitCodes: ["0", "2"] }, resultSchemaFor("describe")),
  ).not.toEqual([]);
});

function resultSchemaFor(command: string): JsonSchema {
  const description = describeCommand(command) as { resultSchema?: JsonSchema } | undefined;
  if (description?.resultSchema === undefined) {
    throw new Error(`Missing result schema for ${command}`);
  }
  return description.resultSchema;
}

function optionResultSchemaFor(command: string, behavior: string): JsonSchema {
  const description = describeCommand(command) as
    | {
        options?: readonly {
          behavior?: string;
          response?: { resultSchema?: JsonSchema };
        }[];
      }
    | undefined;
  const schema = description?.options?.find((option) => option.behavior === behavior)?.response
    ?.resultSchema;
  if (schema === undefined) {
    throw new Error(`Missing ${behavior} result schema for ${command}`);
  }
  return schema;
}

test("uses readable Help and version by default while preserving explicit JSON", async () => {
  const help = new MemoryWriter();
  const version = new MemoryWriter();
  const jsonHelp = new MemoryWriter();
  const jsonVersion = new MemoryWriter();

  expect(await run(["describe", "--help"], { stdout: help })).toBe(0);
  expect(help.value).toContain("Usage: lore describe [command] [options]");
  expect(help.value).toContain("lore describe --json");
  expect(help.value).not.toContain("Complete command contract:");
  expect(help.value).not.toContain("resultSchema:");

  expect(await run(["describe", "--help", "--json"], { stdout: jsonHelp })).toBe(0);
  expect(JSON.parse(jsonHelp.value)).toMatchObject({
    command: "describe",
    ok: true,
    data: { name: "describe" },
  });
  expect(validateProtocolSchema(JSON.parse(jsonHelp.value), protocolResponseSchema)).toEqual([]);

  const describeText = new MemoryWriter();
  expect(await run(["describe", "describe"], { stdout: describeText })).toBe(0);
  expect(describeText.value).toContain("resultSchema:");
  expect(describeText.value).toContain("errorCodes:");
  expect(describeText.value).toContain("exitCodes:");

  expect(await run(["--version"], { stdout: version })).toBe(0);
  expect(version.value).toContain(`Lorelum ${toolVersion}`);
  expect(version.value).toContain(`CLI envelope protocol ${protocolVersion}`);
  expect(version.value).toContain(`Backend internal protocol ${PROTOCOL_VERSION}`);
  expect(version.value).toMatch(
    /Build [a-f0-9]{12} \(source\), revision (?:[a-f0-9]{12}|unknown), (?:clean|dirty|dirty state unknown)\n/,
  );

  expect(
    await run(["--version", "--json"], {
      stdout: jsonVersion,
      traceId: "00000000-0000-4000-8000-000000000001" as never,
    }),
  ).toBe(0);
  const versionResponse = JSON.parse(jsonVersion.value);
  expect(versionResponse).toMatchObject({
    protocolVersion,
    toolVersion,
    command: "version",
    diagnostics: { traceId: "00000000-0000-4000-8000-000000000001" },
    ok: true,
    data: {
      protocolVersion,
      backendProtocolVersion: PROTOCOL_VERSION,
      toolVersion,
      buildKind: "source",
    },
  });
  expect(versionResponse.data.buildIdentity).toMatch(/^[a-f0-9]{64}$/);
  expect(validateProtocolSchema(versionResponse, protocolResponseSchema)).toEqual([]);
  const versionResultSchema = optionResultSchemaFor("lore", "version");
  expect(validateJsonSchema(versionResponse.data, versionResultSchema)).toEqual([]);
  expect(validateJsonSchema({ protocolVersion, toolVersion }, versionResultSchema)).not.toEqual([]);
});

test("accepts the documented equals form of global options", async () => {
  const stdout = new MemoryWriter();

  expect(await run(["--json", "--log-level=debug"], { stdout })).toBe(0);
  expect(JSON.parse(stdout.value)).toMatchObject({ command: "describe", ok: true });
});

test("validates invalid calls before help and version responses", async () => {
  const invalidCalls = [
    ["unknown", "--help"],
    ["describe", "unknown", "--help"],
    ["unknown", "--version"],
    ["--help", "--version"],
    ["describe", "--version"],
    ["--log-level"],
    ["--store-root"],
    ["pack", "install", "agentic-coding", "--store-root="],
    ["--private-token"],
  ];
  await Promise.all(
    invalidCalls.map(async (args) => {
      const stdout = new MemoryWriter();
      const stderr = new MemoryWriter();

      expect(await run(["--json", ...args], { stderr, stdout })).toBe(2);
      expect(JSON.parse(stdout.value)).toMatchObject({
        ok: false,
        error: { code: "usage.invalid", message: expect.any(String) },
      });
      expect(JSON.parse(stdout.value).error.details).toBeUndefined();
      expect(JSON.parse(stdout.value).error.message).not.toBe("The command invocation is invalid.");
      expect(stdout.value).not.toContain("private-token");
      expect(stderr.value).toBe("");
      expect(stderr.value).not.toContain("private-token");
      expect(validateProtocolSchema(JSON.parse(stdout.value), protocolResponseSchema)).toEqual([]);
    }),
  );
});

test("writes default failures to stderr as complete text", async () => {
  const stdout = new MemoryWriter();
  const stderr = new MemoryWriter();

  expect(
    await run(["unknown"], {
      stderr,
      stdout,
      traceId: "00000000-0000-4000-8000-000000000004" as never,
    }),
  ).toBe(2);
  expect(stdout.value).toBe("");
  expect(stderr.value).toBe(`error:
  code: usage.invalid
  message: Unknown command or extra argument. Run lore --help to see valid arguments.
diagnostics:
  traceId: 00000000-0000-4000-8000-000000000004
`);
});

test("every registered command has one actionable message for invalid invocation", async () => {
  for (const definition of commandRegistry) {
    const command = definition.name.split(".");
    const args = [...command, "--not-a-lore-option"];
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();

    // Each invocation checks shared command behavior in registry order.
    // oxlint-disable-next-line no-await-in-loop
    expect(await run(["--json", ...args], { stdout, stderr })).toBe(2);
    const response = JSON.parse(stdout.value);
    expect(response).toMatchObject({
      ok: false,
      error: { code: "usage.invalid" },
    });
    const message = response.error.message as string;
    expect(message).toContain(`Run lore ${command.join(" ")} --help to see valid arguments.`);
    expect(message).not.toBe("The command invocation is invalid.");
    expect(Object.keys(response.error)).toEqual(["code", "message"]);
    expect(validateProtocolSchema(response, protocolResponseSchema)).toEqual([]);

    const text = new MemoryWriter();
    // Keep the text response paired with the JSON response above.
    // oxlint-disable-next-line no-await-in-loop
    expect(await run(args, { stdout: new MemoryWriter(), stderr: text })).toBe(2);
    expect(text.value).toContain(`message: ${message}`);
  }
});

test.each([
  { args: ["query", "text", "--mode", "private-token"] },
  { args: ["logs", "--level", "private-token"] },
  { args: ["--log-level", "private-token"] },
  { args: ["logs", "private-token"] },
])("rejects invalid choices without exposing the input for $args", async ({ args }) => {
  const stdout = new MemoryWriter();
  expect(await run(["--json", ...args], { stdout })).toBe(2);
  const response = JSON.parse(stdout.value);
  expect(response).toMatchObject({ ok: false, error: { code: "usage.invalid" } });
  expect(stdout.value).not.toContain("private-token");
  expect(validateProtocolSchema(response, protocolResponseSchema)).toEqual([]);

  const stderr = new MemoryWriter();
  expect(await run([...args], { stderr })).toBe(2);
  expect(stderr.value).not.toContain("private-token");
});

test("long dynamic command choices identify the positional without echoing input", async () => {
  const stdout = new MemoryWriter();
  expect(await run(["describe", "private-token", "--json"], { stdout })).toBe(2);
  const response = JSON.parse(stdout.value);
  expect(response.error).toEqual({
    code: "usage.invalid",
    message: "<command> must be an allowed value. Run lore describe --json to see valid choices.",
  });
  expect(stdout.value).not.toContain("private-token");
});

test.each([
  { args: ["get", "bad-id"], message: "Practice ID" },
  { args: ["pack", "install", "BadName"], message: "Pack name" },
  { args: ["pack", "list", "bad.name"], message: "Pack name" },
  { args: ["pack", "remove", "bad.name"], message: "Pack name" },
  { args: ["logs", "--limit", "1001"], message: "--limit must be an integer from 1 through 1000" },
  { args: ["feedback", "draft"], message: "exactly one of --trace-id or --input" },
  {
    args: ["backend", "lease", "acquire", "--ttl-ms", "0"],
    message: "--ttl-ms must be an integer from 1000 through 300000",
  },
  {
    args: ["query", "text", "--require-complete", "--min-coverage-percent", "1"],
    message: "Use --require-complete or --min-coverage-percent",
  },
])("retains validator-owned correction for $args", async ({ args, message }) => {
  const stdout = new MemoryWriter();
  expect(await run(["--json", ...args], { stdout })).toBe(2);
  const response = JSON.parse(stdout.value);
  expect(response.error).toEqual({
    code: "usage.invalid",
    message: expect.stringContaining(message),
  });
  expect(validateProtocolSchema(response, protocolResponseSchema)).toEqual([]);

  const stderr = new MemoryWriter();
  expect(await run([...args], { stderr })).toBe(2);
  expect(stderr.value).toContain(`message: ${response.error.message}`);
});

test("returns a query option's valid range in one message in both formats", async () => {
  const stdout = new MemoryWriter();
  const stderr = new MemoryWriter();

  expect(
    await run(["--json", "query", "release validation", "--min-coverage-percent", "101"], {
      stderr,
      stdout,
    }),
  ).toBe(2);
  const response = JSON.parse(stdout.value);
  expect(response).toMatchObject({
    protocolVersion: 2,
    command: "query",
    ok: false,
    error: {
      code: "usage.invalid",
      message: "--min-coverage-percent must be an integer from 0 through 100.",
    },
  });
  expect(validateProtocolSchema(response, protocolResponseSchema)).toEqual([]);

  const textStdout = new MemoryWriter();
  const textStderr = new MemoryWriter();
  expect(
    await run(["query", "release validation", "--min-coverage-percent", "101"], {
      stderr: textStderr,
      stdout: textStdout,
    }),
  ).toBe(2);
  expect(textStdout.value).toBe("");
  expect(textStderr.value).toContain("code: usage.invalid");
  expect(textStderr.value).toContain(
    "  message: --min-coverage-percent must be an integer from 0 through 100.\n",
  );
});

test("negative integer query options show the accepted range", async () => {
  await Promise.all(
    (
      [
        ["--max-wait-ms", 120_000],
        ["--min-coverage-percent", 100],
      ] as const
    ).map(async ([option, max]) => {
      const stdout = new MemoryWriter();
      const stderr = new MemoryWriter();

      expect(
        await run(["--json", "query", "release validation", option, "-1"], { stderr, stdout }),
      ).toBe(2);
      expect(JSON.parse(stdout.value).error).toEqual({
        code: "usage.invalid",
        message: `${option} must be an integer from 0 through ${max}.`,
      });
      expect(stderr.value).toBe("");
    }),
  );
});

test("returns a configuration repair target in one message in both formats", async () => {
  const home = await mkdtemp(join(tmpdir(), "lorelum-error-messages-"));
  await mkdir(join(home, ".lorelum"));
  await writeFile(join(home, ".lorelum", "config.yaml"), "query:\n  maxWaitMs: nope\n");
  try {
    // os.homedir() consults the environment only at process start on some
    // platforms, so the isolated HOME must be given to a real child process.
    const json = await runCliProcess(["--json", "query", "release validation"], home);
    expect(json.exitCode).toBe(2);
    const response = JSON.parse(json.stdout);
    const message = response.error.message;
    expect(response).toMatchObject({
      protocolVersion: 2,
      command: "query",
      ok: false,
      error: {
        code: "query.config-invalid",
      },
    });
    expect(message).toContain("integer from 0 through 120000");
    expect(message).toContain(join(home, ".lorelum", "config.yaml"));
    expect(message).toContain("Received string");
    expect(message).not.toContain("nope");
    expect(validateProtocolSchema(response, protocolResponseSchema)).toEqual([]);

    const text = await runCliProcess(["query", "release validation"], home);
    expect(text.exitCode).toBe(2);
    expect(text.stdout).toBe("");
    expect(text.stderr).toContain("code: query.config-invalid");
    expect(text.stderr).toContain(`  message: ${message}\n`);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("query keeps its method snapshot until the next run when config changes between consumers", async () => {
  const home = await mkdtemp(join(tmpdir(), "lorelum-invocation-config-"));
  try {
    const child = Bun.spawn(
      [
        process.execPath,
        "--eval",
        `
          import { mkdir, writeFile } from "node:fs/promises";
          import { resolveLorelumPaths } from "@lorelum/config";
          import { run } from ${JSON.stringify(join(import.meta.dir, "main.ts"))};
          import { createQueryCommand } from ${JSON.stringify(join(import.meta.dir, "query/query-command.ts"))};
          import { loadQuerySettings } from ${JSON.stringify(join(import.meta.dir, "query/settings.ts"))};

          const paths = resolveLorelumPaths();
          await mkdir(paths.rootDirectory, { recursive: true });
          await writeFile(paths.configFile, "query:\\n  maxWaitMs: 100\\n");
          const definition = createQueryCommand({
            storageRoot: { rootPath: ${JSON.stringify(join(home, "store"))} },
            queryService: { async query() { throw new Error("semantic query must use Backend"); } },
            createClient: async () => ({
              query: async () => ({
                mode: "semantic", profileId: "a".repeat(64), coverage: "complete", ranking: "rrf60", results: [],
              }),
            }),
            loadSettings: async (readConfig) => {
              const settings = await loadQuerySettings({}, readConfig);
              await writeFile(paths.configFile, "query:\\n  maxWaitMs: invalid\\n  retrievalMethod: single-vector\\n");
              return settings;
            },
          });
          const responses = [];
          for (let invocation = 0; invocation < 2; invocation++) {
            let output = "";
            const exitCode = await run(["--json", "query", "snapshot"], {
              registry: [definition],
              stdout: { write(message) { output += message; } },
              stderr: { write(message) { throw new Error(message); } },
            });
            responses.push({ exitCode, response: JSON.parse(output) });
          }
          console.log(JSON.stringify(responses));
        `,
      ],
      {
        cwd: import.meta.dir,
        env: { ...process.env, HOME: home, USERPROFILE: home },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
    const [first, second] = JSON.parse(stdout);
    expect(first).toMatchObject({
      exitCode: 0,
      response: {
        ok: true,
        data: { mode: "semantic", retrievalMethod: "multi-view-vector", ranking: "rrf60" },
      },
    });
    expect(second).toMatchObject({
      exitCode: 2,
      response: { ok: false, error: { code: "query.config-invalid" } },
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test.each([
  { args: ["--json", "describe"], failed: false },
  { args: ["--json", "query", "--help", "--debug"], failed: false },
  { args: ["--json", "query", "text", "--top-k", "bad"], failed: true },
])("persists one lifecycle path for $args and retains failure stacks", async ({ args, failed }) => {
  const home = await mkdtemp(join(tmpdir(), "lorelum-command-lifecycle-"));
  try {
    const result = await runCliProcess(args, home);
    expect(result.exitCode).toBe(failed ? 2 : 0);
    const response = JSON.parse(result.stdout);
    const logs = await readManagedLogs({
      rootDirectory: join(home, ".lorelum", "logs"),
      traceId: response.diagnostics.traceId,
    });
    expect(logs.missing).toEqual([]);
    const messages = logs.records.map((record) => record.message);
    expect(messages).toEqual(
      failed
        ? ["cli.command.completed", "command.failed"]
        : (args as readonly string[]).includes("--debug")
          ? ["command.debug-enabled", "cli.command.completed"]
          : ["cli.command.completed"],
    );
    if (failed) {
      expect(
        logs.records.find((record) => record.message === "command.failed")?.error,
      ).toMatchObject({
        stack: expect.any(String),
      });
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("rejects inapplicable global options even when --help is present", async () => {
  const stdout = new MemoryWriter();
  const stderr = new MemoryWriter();
  const exitCode = await run(["backend", "status", "--project-root", "/tmp/x", "--help"], {
    stdout,
    stderr,
  });
  expect(exitCode).toBe(2);
  expect(stderr.value).toContain("--project-root is not available");
});

test("ignores --debug after -- positional delimiter", async () => {
  const logDirectory = await mkdtemp(join(tmpdir(), "lorelum-debug-delimiter-"));
  try {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();
    await run(["query", "--", "--debug", "--mode", "keyword", "--store-root", logDirectory], {
      stdout,
      stderr,
      logDirectory,
    });
    const logs = await readManagedLogs({ rootDirectory: logDirectory, limit: 20 });
    expect(logs.records.some((record) => record.message === "command.debug-enabled")).toBe(false);
  } finally {
    await rm(logDirectory, { recursive: true, force: true });
  }
});

test.each([
  { args: ["query", "text", "--top-k", "invalid"] },
  { args: ["query", "text", "--max-wait-ms", "-1"] },
  { args: ["query", "", "--mode", "keyword"] },
])("invalid CLI input retains priority over an unreadable document for $args", async ({ args }) => {
  const home = await mkdtemp(join(tmpdir(), "lorelum-input-config-priority-"));
  try {
    await mkdir(join(home, ".lorelum"));
    await writeFile(join(home, ".lorelum", "config.yaml"), "query: [broken\n");
    const result = await runCliProcess(
      ["--json", "--store-root", join(home, "store"), ...args],
      home,
    );
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      error: { code: "usage.invalid" },
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("invalid query.textView fails in both semantic and keyword modes without leaking values", async () => {
  const home = await mkdtemp(join(tmpdir(), "lorelum-text-view-invalid-"));
  try {
    await mkdir(join(home, ".lorelum"));
    await writeFile(
      join(home, ".lorelum", "config.yaml"),
      "query:\n  textView: private-custom-view\n",
    );
    await Promise.all(
      [
        ["--json", "--store-root", join(home, "store"), "query", "release validation"],
        [
          "--json",
          "--store-root",
          join(home, "store"),
          "query",
          "release validation",
          "--mode",
          "keyword",
        ],
      ].map(async (args) => {
        const result = await runCliProcess(args, home);
        expect(result.exitCode).toBe(2);
        const response = JSON.parse(result.stdout);
        expect(response).toMatchObject({
          command: "query",
          ok: false,
          error: { code: "query.config-invalid" },
        });
        expect(response.error.message).toContain("query.textView");
        expect(response.error.message).not.toContain("private-custom-view");
        expect(validateProtocolSchema(response, protocolResponseSchema)).toEqual([]);
      }),
    );

    const usage = await runCliProcess(
      [
        "--json",
        "--store-root",
        join(home, "store"),
        "query",
        "release validation",
        "--top-k",
        "x",
      ],
      home,
    );
    expect(usage.exitCode).toBe(2);
    expect(JSON.parse(usage.stdout)).toMatchObject({
      command: "query",
      ok: false,
      error: { code: "usage.invalid" },
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("keyword query ignores invalid semantic-only maxWaitMs, minCoveragePercent, and retrievalMethod while applying query.textView", async () => {
  const home = await mkdtemp(join(tmpdir(), "lorelum-keyword-isolation-"));
  try {
    await mkdir(join(home, ".lorelum"));
    await writeFile(
      join(home, ".lorelum", "config.yaml"),
      "query:\n  textView: id-only\n  maxWaitMs: -1\n  minCoveragePercent: 200\n  retrievalMethod: invalid\n",
    );
    const projectRoot = join(home, "project");
    const packDir = join(projectRoot, ".lorelum", "packs", "demo");
    await mkdir(join(packDir, "practices"), { recursive: true });
    await writeFile(
      join(packDir, "pack.yaml"),
      "name: demo\nversion: 0.1.0\ndescription: Keyword isolation test pack\n",
    );
    await writeFile(
      join(packDir, "practices", "auth.md"),
      [
        "---",
        "id: demo.auth",
        "title: Authenticate requests consistently",
        "stage: implementation",
        "tech_stack: [typescript]",
        "applies_when: verifying authentication tokens in keyword isolation tests",
        "severity: warn",
        "---",
        "",
        "Verify authentication tokens consistently.",
        "",
      ].join("\n"),
    );
    const keyword = await runCliProcess(
      [
        "--store-root",
        join(home, "store"),
        "--project-root",
        projectRoot,
        "--cache-root",
        join(home, "cache"),
        "query",
        "authentication tokens",
        "--mode",
        "keyword",
      ],
      home,
    );
    expect(keyword.exitCode).toBe(0);
    expect(keyword.stderr).toBe("");
    expect(keyword.stdout).toContain("mode: keyword");
    expect(keyword.stdout).toContain("practiceId: demo.auth");
    expect(keyword.stdout).not.toContain("appliesWhen:");
    expect(keyword.stdout).not.toContain("title:");

    const semantic = await runCliProcess(
      ["--json", "--store-root", join(home, "store"), "query", "anything"],
      home,
    );
    expect(semantic.exitCode).toBe(2);
    expect(JSON.parse(semantic.stdout)).toMatchObject({
      command: "query",
      ok: false,
      error: { code: "query.config-invalid" },
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
