import { expect, test } from "bun:test";

import { createProgram } from "./create-program.js";
import { run } from "./main.js";
import {
  commandRegistry,
  describeCommand,
  snapshotCommandDefinitions,
  type CommandDefinition,
} from "./registry.js";
import { CliError, cliErrorCodes, frameworkErrorCodes } from "./runtime/errors.js";
import { Logger } from "./runtime/logger.js";

class MemoryWriter {
  value = "";

  write(message: string): void {
    this.value += message;
  }
}

const futureCommand: CommandDefinition = {
  name: "future",
  summary: "Temporary registry regression command.",
  positionals: [],
  options: [
    {
      longFlag: "--future-mode",
      description: "Exercise command-specific option registration.",
      value: { name: "mode", required: true },
      optionRequired: true,
      values: ["safe"],
    },
  ],
  resultSchema: { type: "object" },
  errorCodes: frameworkErrorCodes,
  exitCodes: [0, 2],
  handler: async (invocation) => {
    await Promise.resolve();
    return { data: { mode: invocation.options.futureMode } };
  },
};

test("exposes an immutable production command registry", () => {
  expect(Object.isFrozen(commandRegistry)).toBe(true);
  expect(Object.isFrozen(commandRegistry[0])).toBe(true);
  expect(Object.isFrozen(commandRegistry[0]?.positionals)).toBe(true);
  expect(Object.isFrozen(commandRegistry[0]?.resultSchema)).toBe(true);
});

test("discovers the supported Pack lifecycle and catalog commands", () => {
  const update = describeCommand("pack.update") as {
    name: string;
    usage: string;
    options: readonly { name: string }[];
    errorCodes: readonly string[];
  };
  expect(update.name).toBe("pack.update");
  expect(update.usage).toBe("pack update [pack[@version]...]");
  expect(update.options.map((option) => option.name)).toEqual([
    "-h, --help",
    "--json",
    "--debug",
    "--log-level <level>",
    "--store-root <path>",
    "--registry <source>",
    "--path <directory>",
    "-i, --interactive",
  ]);
  expect(update.errorCodes).toContain("pack.not-installed");
  expect(update).toMatchObject({ exitCodes: [0, 1, 2] });
  expect(describeCommand("pack.outdated")).toMatchObject({
    usage: "pack outdated [pack...]",
    positionals: [{ name: "pack", required: false, variadic: true }],
    exitCodes: [0, 1, 2],
  });

  const remove = describeCommand("pack.remove") as {
    name: string;
    usage: string;
    options: readonly { name: string }[];
    errorCodes: readonly string[];
  };
  expect(remove.name).toBe("pack.remove");
  expect(remove.usage).toBe("pack remove <pack>");
  expect(remove.options.map((option) => option.name)).toEqual([
    "-h, --help",
    "--json",
    "--debug",
    "--log-level <level>",
    "--store-root <path>",
  ]);
  expect(remove.errorCodes).toContain("pack.not-installed");

  const list = describeCommand("pack.list") as {
    name: string;
    usage: string;
    options: readonly { name: string }[];
    errorCodes: readonly string[];
  };
  expect(list.name).toBe("pack.list");
  expect(list.usage).toBe("pack list [pack]");
  expect(list.options.map((option) => option.name)).toEqual([
    "-h, --help",
    "--json",
    "--debug",
    "--log-level <level>",
    "--store-root <path>",
    "--details",
    "--verbose",
  ]);
  expect(list.errorCodes).toContain("pack.not-installed");
});

test("describes query-context commands without reducing them to Store-only behavior", () => {
  const query = describeCommand("query") as { summary: string };
  const indexBuild = describeCommand("index.build") as { summary: string };
  const indexRebuild = describeCommand("index.rebuild") as { summary: string };
  const indexStatus = describeCommand("index.status") as { summary: string };

  expect(query.summary).toBe("Find current Practices by semantic or keyword relevance.");
  expect(indexBuild.summary).toBe("Build a semantic index for the selected query context.");
  expect(indexRebuild.summary).toBe("Replace the selected query context's semantic index.");
  expect(indexStatus.summary).toBe("Report the selected query context's semantic index status.");
});

test("rejects command metadata that omits framework errors or exit codes", () => {
  expect(() =>
    snapshotCommandDefinitions([{ ...futureCommand, errorCodes: [cliErrorCodes.usageInvalid] }]),
  ).toThrow(cliErrorCodes.runtimeUnexpected);
  expect(() => snapshotCommandDefinitions([{ ...futureCommand, exitCodes: [0] }])).toThrow(
    "exit code 2",
  );
});

test("rejects registry definitions that would make parser metadata ambiguous", () => {
  expect(() => snapshotCommandDefinitions([futureCommand, futureCommand])).toThrow(
    'Command name "future" is declared more than once.',
  );
  expect(() =>
    snapshotCommandDefinitions([
      futureCommand,
      {
        ...futureCommand,
        name: "nested",
        positionals: [{ name: "target", required: false }],
        options: [],
      },
      { ...futureCommand, name: "nested.child", options: [] },
    ]),
  ).toThrow("cannot combine local arguments with child commands");
  expect(() =>
    snapshotCommandDefinitions([
      {
        ...futureCommand,
        name: "conflicting-option",
        options: [
          {
            longFlag: "--log-level",
            description: "Conflict.",
            value: { name: "level", required: true },
            optionRequired: false,
          },
        ],
      },
    ]),
  ).toThrow('conflicting option "--log-level"');
  expect(() =>
    snapshotCommandDefinitions([
      {
        ...futureCommand,
        name: "conflicting-short-option",
        options: [
          {
            longFlag: "--local-help",
            shortFlag: "-h",
            description: "Conflict.",
            optionRequired: false,
          },
        ],
      },
    ]),
  ).toThrow('conflicting option "-h"');
  expect(() =>
    snapshotCommandDefinitions([
      {
        ...futureCommand,
        name: "reserved-behavior",
        options: [
          {
            longFlag: "--local-help",
            description: "Invalid framework behavior.",
            optionRequired: false,
            behavior: "help",
          },
        ],
      },
    ]),
  ).toThrow("cannot declare framework option behavior");
  expect(() =>
    snapshotCommandDefinitions([
      {
        ...futureCommand,
        name: "required-default",
        options: [
          {
            longFlag: "--mode",
            description: "Contradictory option.",
            value: { name: "mode", required: true },
            optionRequired: true,
            defaultValue: "safe",
          },
        ],
      },
    ]),
  ).toThrow("cannot default a required option");
  expect(() =>
    snapshotCommandDefinitions([
      {
        ...futureCommand,
        name: "invalid-default",
        options: [
          {
            longFlag: "--mode",
            description: "Invalid default.",
            value: { name: "mode", required: true },
            optionRequired: false,
            defaultValue: "unsafe",
            values: ["safe"],
          },
        ],
      },
    ]),
  ).toThrow("option default must be one of its choices");
  expect(() =>
    snapshotCommandDefinitions([
      {
        ...futureCommand,
        name: "parent",
        options: [
          {
            longFlag: "--mode",
            description: "Parent mode.",
            value: { name: "mode", required: true },
            optionRequired: false,
          },
        ],
      },
      {
        ...futureCommand,
        name: "parent.child",
        options: [],
      },
    ]),
  ).toThrow('Command "parent" cannot combine local arguments with child commands');
});

test("describes registered commands from a single registry", () => {
  const rootDescription = describeCommand();
  expect(rootDescription).toMatchObject({
    name: "lore",
    options: [
      { behavior: "help", name: "-h, --help", scope: "global" },
      { behavior: "json", name: "--json", scope: "global" },
      {
        behavior: "version",
        name: "-V, --version",
        scope: "root",
        response: {
          command: "version",
          resultSchema: {
            required: [
              "protocolVersion",
              "backendProtocolVersion",
              "toolVersion",
              "buildIdentity",
              "revision",
              "dirty",
              "buildKind",
            ],
            type: "object",
          },
        },
      },
      {
        behavior: "debug",
        name: "--debug",
        scope: "global",
      },
      {
        behavior: "log-level",
        defaultValue: "error",
        name: "--log-level <level>",
        scope: "global",
      },
      {
        behavior: "store-root",
        name: "--store-root <path>",
        scope: "global",
      },
      {
        behavior: "project-root",
        name: "--project-root <path>",
        scope: "global",
      },
      {
        behavior: "no-project",
        name: "--no-project",
        scope: "global",
      },
      {
        behavior: "cache-root",
        name: "--cache-root <path>",
        scope: "global",
      },
    ],
    commands: [
      {
        name: "describe",
        positionals: [
          {
            name: "command",
            values: [
              "describe",
              "pack.install",
              "pack.update",
              "pack.outdated",
              "update",
              "registry.add",
              "registry.list",
              "registry.remove",
              "registry.set-default",
              "registry.packs",
              "reminder.dismiss",
              "hint.list",
              "hint.clear",
              "hint.drop",
              "hint.pin",
              "hint.unpin",
              "trigger.explain",
              "pack.remove",
              "get",
              "init",
              "context.status",
              "cache.status",
              "cache.prune",
              "logs",
              "feedback.draft",
              "query",
              "pack.list",
              "backend.start",
              "backend.status",
              "backend.stop",
              "backend.lease.acquire",
              "backend.lease.renew",
              "backend.lease.release",
              "model.load",
              "model.status",
              "model.unload",
              "index.status",
              "index.build",
              "index.rebuild",
              "index.operation",
              "format",
              "i18n.sync",
              "validate",
            ],
          },
        ],
      },
      {
        name: "pack.install",
        positionals: [{ name: "pack[@version]", required: false }],
      },
      {
        name: "pack.update",
        positionals: [{ name: "pack[@version]", required: false, variadic: true }],
      },
      { name: "pack.outdated", positionals: [{ name: "pack", required: false, variadic: true }] },
      { name: "update", positionals: [] },
      {
        name: "registry.add",
        positionals: [
          { name: "alias", required: true },
          { name: "locator", required: false },
        ],
      },
      { name: "registry.list", positionals: [] },
      { name: "registry.remove", positionals: [{ name: "alias", required: true }] },
      {
        name: "registry.set-default",
        positionals: [{ name: "alias|official", required: true }],
      },
      { name: "registry.packs", positionals: [{ name: "source", required: false }] },
      { name: "reminder.dismiss", positionals: [{ name: "id", required: true }] },
      { name: "hint.list", positionals: [] },
      { name: "hint.clear", positionals: [] },
      { name: "hint.drop", positionals: [{ name: "practice-id", required: true }] },
      { name: "hint.pin", positionals: [{ name: "practice-id", required: true }] },
      { name: "hint.unpin", positionals: [{ name: "practice-id", required: true }] },
      { name: "trigger.explain", positionals: [{ name: "paths", required: false, variadic: true }] },
      { name: "pack.remove", positionals: [{ name: "pack", required: true }] },
      { name: "get", positionals: [{ name: "practice-id", required: true }] },
      { name: "init", positionals: [] },
      { name: "context.status", positionals: [] },
      { name: "cache.status", positionals: [] },
      { name: "cache.prune", positionals: [] },
      { name: "logs", positionals: [{ name: "action", required: false }] },
      { name: "feedback.draft", positionals: [] },
      { name: "query", positionals: [{ name: "text", required: true }] },
      { name: "pack.list", positionals: [{ name: "pack", required: false }] },
      { name: "backend.start" },
      { name: "backend.status" },
      { name: "backend.stop" },
      { name: "backend.lease.acquire" },
      { name: "backend.lease.renew", positionals: [{ name: "lease-id", required: true }] },
      { name: "backend.lease.release", positionals: [{ name: "lease-id", required: true }] },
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
  });
  expect(describeCommand("describe")).toMatchObject({
    options: [
      { behavior: "help", scope: "global" },
      { behavior: "json", scope: "global" },
      { behavior: "debug", scope: "global" },
      { behavior: "log-level", scope: "global" },
      { behavior: "store-root", scope: "global" },
    ],
  });
  expect(describeCommand("list")).toBeUndefined();
  const install = describeCommand("pack.install") as {
    options: readonly { name: string }[];
    usage: string;
  };
  expect(install.usage).toBe("pack install [pack[@version]]");
  expect(install.options.map((option) => option.name)).toEqual([
    "-h, --help",
    "--json",
    "--debug",
    "--log-level <level>",
    "--store-root <path>",
    "--registry <source>",
    "--path <directory>",
  ]);
  const versionResponse = (
    rootDescription as {
      options: readonly { behavior?: string; response?: Record<string, unknown> }[];
    }
  ).options.find((option) => option.behavior === "version")?.response;
  expect(versionResponse).toBeDefined();
  expect(versionResponse).not.toHaveProperty("data");
});

test("registers every command definition with an executable handler", () => {
  for (const command of commandRegistry) {
    const description = describeCommand(command.name) as { name: string; usage: string };
    expect(description.name).toBe(command.name);
    expect(description.usage).toContain(command.name.replaceAll(".", " "));
    expect(command.handler).toBeInstanceOf(Function);
  }
});

test("derives parser options and describe metadata from registered commands", async () => {
  const definitions = [...commandRegistry, futureCommand];
  expect(describeCommand("future", definitions)).toMatchObject({
    name: "future",
    options: [
      { behavior: "help", scope: "global" },
      { behavior: "json", scope: "global" },
      { behavior: "debug", scope: "global" },
      { behavior: "log-level", scope: "global" },
      { behavior: "store-root", scope: "global" },
      { name: "--future-mode <mode>", scope: "command" },
    ],
  });
  expect(describeCommand("describe", definitions)).toMatchObject({
    positionals: [
      {
        name: "command",
        values: [
          "describe",
          "pack.install",
          "pack.update",
          "pack.outdated",
          "update",
          "registry.add",
          "registry.list",
          "registry.remove",
          "registry.set-default",
          "registry.packs",
          "reminder.dismiss",
          "hint.list",
          "hint.clear",
          "hint.drop",
          "hint.pin",
          "hint.unpin",
          "trigger.explain",
          "pack.remove",
          "get",
          "init",
          "context.status",
          "cache.status",
          "cache.prune",
          "logs",
          "feedback.draft",
          "query",
          "pack.list",
          "backend.start",
          "backend.status",
          "backend.stop",
          "backend.lease.acquire",
          "backend.lease.renew",
          "backend.lease.release",
          "model.load",
          "model.status",
          "model.unload",
          "index.status",
          "index.build",
          "index.rebuild",
          "index.operation",
          "format",
          "i18n.sync",
          "validate",
          "future",
        ],
      },
    ],
  });

  const stdout = new MemoryWriter();
  expect(
    await run(["future", "--future-mode", "safe", "--json"], { registry: definitions, stdout }),
  ).toBe(0);
  expect(JSON.parse(stdout.value)).toMatchObject({ command: "future", data: { mode: "safe" } });

  const missingRequiredOption = new MemoryWriter();
  expect(
    await run(["future", "--json"], { registry: definitions, stdout: missingRequiredOption }),
  ).toBe(2);

  const unsupportedOptionValue = new MemoryWriter();
  expect(
    await run(["future", "--future-mode", "unsafe", "--json"], {
      registry: definitions,
      stdout: unsupportedOptionValue,
    }),
  ).toBe(2);

  const help = new MemoryWriter();
  expect(await run(["future", "--help", "--json"], { registry: definitions, stdout: help })).toBe(
    0,
  );
  expect(JSON.parse(help.value)).toMatchObject({ command: "describe", data: { name: "future" } });
});

test("keeps parser and describe on the same immutable program snapshot", async () => {
  const definitions: CommandDefinition[] = [...commandRegistry, futureCommand];
  const stdout = new MemoryWriter();
  const stderr = new MemoryWriter();
  const program = createProgram(
    { logger: new Logger(stderr) },
    stdout,
    { selectCommand() {}, setExitCode() {} },
    definitions,
    "json",
  );

  definitions.pop();
  await program.parseAsync(["future", "--help"], { from: "user" });

  expect(JSON.parse(stdout.value)).toMatchObject({
    command: "describe",
    data: { name: "future" },
  });
});

test("returns exit code 1 with a successful blocking domain result", async () => {
  const blockingCommand: CommandDefinition = {
    name: "future-domain",
    summary: "Report a completed blocking domain finding.",
    positionals: [],
    options: [],
    resultSchema: { type: "object" },
    errorCodes: frameworkErrorCodes,
    exitCodes: [0, 1, 2],
    handler: () => ({ data: { blocking: true }, exitCode: 1 }),
  };
  const stdout = new MemoryWriter();

  expect(
    await run(["future-domain", "--json"], {
      registry: [...commandRegistry, blockingCommand],
      stdout,
    }),
  ).toBe(1);
  expect(stdout.value.trimEnd().split("\n")).toHaveLength(1);
  expect(JSON.parse(stdout.value)).toMatchObject({
    command: "future-domain",
    data: { blocking: true },
    ok: true,
  });
});

test("renders one failure when a handler returns an undeclared completion", async () => {
  const command: CommandDefinition = {
    name: "future-undeclared-exit",
    summary: "Exercise centralized completion validation.",
    positionals: [],
    options: [],
    resultSchema: { type: "object" },
    errorCodes: frameworkErrorCodes,
    exitCodes: [0, 2],
    handler: () => ({ data: { blocking: true }, exitCode: 1 }),
  };
  const stdout = new MemoryWriter();

  expect(
    await run([command.name, "--json"], { registry: [...commandRegistry, command], stdout }),
  ).toBe(2);
  expect(stdout.value.trimEnd().split("\n")).toHaveLength(1);
  expect(JSON.parse(stdout.value)).toMatchObject({
    command: command.name,
    error: { code: cliErrorCodes.runtimeUnexpected },
    ok: false,
  });
});

test("normalizes non-JSON-safe handler data before any success is written", async () => {
  const command: CommandDefinition = {
    name: "future-invalid-data",
    summary: "Exercise the JSON-safe process boundary.",
    positionals: [],
    options: [],
    resultSchema: { type: "object" },
    errorCodes: frameworkErrorCodes,
    exitCodes: [0, 2],
    handler: () => ({ data: undefined as never }),
  };
  const stdout = new MemoryWriter();

  expect(
    await run([command.name, "--json"], { registry: [...commandRegistry, command], stdout }),
  ).toBe(2);
  expect(stdout.value.trimEnd().split("\n")).toHaveLength(1);
  expect(JSON.parse(stdout.value)).toMatchObject({
    command: command.name,
    error: { code: cliErrorCodes.runtimeUnexpected },
    ok: false,
  });
});

test("normalizes handler errors that are not visible in command metadata", async () => {
  const command: CommandDefinition = {
    name: "future-failure",
    summary: "Exercise the visible error allowlist.",
    positionals: [],
    options: [],
    resultSchema: { type: "object" },
    errorCodes: frameworkErrorCodes,
    exitCodes: [0, 2],
    handler: () => {
      throw new CliError("domain.private", "Private handler detail.");
    },
  };
  const stdout = new MemoryWriter();

  expect(
    await run(["future-failure", "--json"], {
      registry: [...commandRegistry, command],
      stdout,
    }),
  ).toBe(2);
  expect(JSON.parse(stdout.value)).toMatchObject({
    command: "future-failure",
    error: {
      code: cliErrorCodes.runtimeUnexpected,
      message: "The command could not be completed.",
    },
    ok: false,
  });
  expect(stdout.value).not.toContain("domain.private");
  expect(stdout.value).not.toContain("Private handler detail");
});

test("preserves handler errors declared in command metadata", async () => {
  const command: CommandDefinition = {
    name: "future-visible-failure",
    summary: "Exercise a declared domain error.",
    positionals: [],
    options: [],
    resultSchema: { type: "object" },
    errorCodes: [...frameworkErrorCodes, "domain.visible"],
    exitCodes: [0, 2],
    handler: () => {
      throw new CliError("domain.visible", "The domain call could not be completed.");
    },
  };
  const stdout = new MemoryWriter();

  expect(
    await run(["future-visible-failure", "--json"], {
      registry: [...commandRegistry, command],
      stdout,
    }),
  ).toBe(2);
  expect(JSON.parse(stdout.value)).toMatchObject({
    command: "future-visible-failure",
    error: {
      code: "domain.visible",
      message: "The domain call could not be completed.",
    },
    ok: false,
  });
});

test("registers parent and nested commands from dotted command names", async () => {
  const definitions: readonly CommandDefinition[] = [
    ...commandRegistry,
    {
      name: "config",
      summary: "Return configuration capabilities.",
      positionals: [],
      options: [],
      resultSchema: { type: "object" },
      errorCodes: frameworkErrorCodes,
      exitCodes: [0, 2],
      handler: () => ({ data: { kind: "root" } }),
    },
    {
      name: "config.path",
      summary: "Return the selected configuration path.",
      positionals: [],
      options: [],
      resultSchema: { type: "object" },
      errorCodes: frameworkErrorCodes,
      exitCodes: [0, 2],
      handler: () => ({ data: { kind: "nested" } }),
    },
  ];

  const root = new MemoryWriter();
  expect(await run(["config", "--json"], { registry: definitions, stdout: root })).toBe(0);
  expect(JSON.parse(root.value)).toMatchObject({ command: "config", data: { kind: "root" } });

  const nested = new MemoryWriter();
  expect(await run(["config", "path", "--json"], { registry: definitions, stdout: nested })).toBe(
    0,
  );
  expect(JSON.parse(nested.value)).toMatchObject({
    command: "config.path",
    data: { kind: "nested" },
  });

  const description = new MemoryWriter();
  expect(
    await run(["describe", "config.path", "--json"], {
      registry: definitions,
      stdout: description,
    }),
  ).toBe(0);
  expect(JSON.parse(description.value)).toMatchObject({
    command: "describe",
    data: { name: "config.path", usage: "config path" },
  });
});

test("reuses already-validated registry snapshots in O(1) without trusting unvalidated frozen arrays", () => {
  expect(snapshotCommandDefinitions(commandRegistry)).toBe(commandRegistry);

  const customSnapshot = snapshotCommandDefinitions([...commandRegistry, futureCommand]);
  expect(snapshotCommandDefinitions(customSnapshot)).toBe(customSnapshot);

  const externallyFrozenInvalid = Object.freeze([
    Object.freeze({
      ...futureCommand,
      name: "Invalid Name",
    }),
  ]);
  expect(() => snapshotCommandDefinitions(externallyFrozenInvalid)).toThrow(
    'Command name "Invalid Name" must be a dotted kebab-case id.',
  );
});

test("keeps Help metadata out of describe JSON and declares Store-root Help targets on commands", () => {
  const queryDescription = describeCommand("query") as Record<string, unknown>;
  expect(queryDescription.help).toBeUndefined();
  expect(queryDescription.usesStoreRoot).toBeUndefined();
  const options = queryDescription.options as Array<Record<string, unknown>>;
  for (const option of options) {
    expect(option.helpHint).toBeUndefined();
  }

  const storeCommands = new Set(
    commandRegistry
      .filter((definition) => definition.usesStoreRoot === true)
      .map((definition) => definition.name),
  );
  expect(storeCommands).toEqual(
    new Set([
      "pack.install",
      "pack.list",
      "pack.outdated",
      "pack.update",
      "pack.remove",
      "query",
      "get",
      "index.status",
      "index.build",
      "index.rebuild",
      "context.status",
      "trigger.explain",
    ]),
  );
});

test("discovers session read-Practice hint working-set commands", () => {
  const list = describeCommand("hint.list") as {
    name: string;
    usage: string;
    options: readonly { name: string }[];
    errorCodes: readonly string[];
  };
  expect(list.name).toBe("hint.list");
  expect(list.usage).toBe("hint list");
  expect(list.options.map((option) => option.name)).toContain("--host <host-key>");
  expect(list.options.map((option) => option.name)).toContain("--session <session-id>");
  expect(list.errorCodes).toContain("hint.session-required");

  const pin = describeCommand("hint.pin") as {
    name: string;
    usage: string;
    errorCodes: readonly string[];
  };
  expect(pin.name).toBe("hint.pin");
  expect(pin.usage).toBe("hint pin <practice-id>");
  expect(pin.errorCodes).toContain("hint.not-found");
  expect(pin.errorCodes).toContain("hint.pin-limit");

  expect(describeCommand("hint.clear")).toMatchObject({ usage: "hint clear" });
  expect(describeCommand("hint.drop")).toMatchObject({ usage: "hint drop <practice-id>" });
  expect(describeCommand("hint.unpin")).toMatchObject({ usage: "hint unpin <practice-id>" });
});
