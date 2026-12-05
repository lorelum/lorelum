import type { ConfigReader } from "@lorelum/config";
import { PROTOCOL_VERSION } from "@lorelum/backend/protocol";
import {
  protocolVersion,
  toolVersion,
  type JsonSchema,
  type JsonValue,
} from "./output/protocol.js";
import { commandUsageLine, positionalSyntax } from "./command-path.js";
import { renderVersionText } from "./output/presentation.js";
import type { TextRenderer } from "./output/render.js";
import type { LogEmitter, TraceId } from "@lorelum/log";
import {
  createListService,
  createLocalStore,
  createQueryService,
  defaultStorageRoot,
} from "@lorelum/engine";
import { frameworkErrorCodes, invalidInvocationError } from "./runtime/errors.js";
import { logLevels } from "./runtime/logger.js";
import { createInstallCommand } from "./install/install-command.js";
import { createOutdatedCommand } from "./install/outdated-command.js";
import { createUpdateCommand } from "./install/update-command.js";
import { createPackMigrateCommand } from "./install/migrate-command.js";
import { createGetCommand } from "./get/get-command.js";
import { defaultPracticeHints } from "./practice-hints/backend.js";
import { createQueryCommand } from "./query/query-command.js";
import { createProcessSemanticRuntimeClient } from "./query/runtime-client";
import { createListCommand } from "./list/list-command.js";
import { createRemoveCommand } from "./uninstall/uninstall-command.js";
import {
  createBackendCommands,
  createProcessBackendSupervisor,
} from "./backend/control-commands.js";
import { createModelCommands } from "./model/commands";
import { createProcessBackendClient } from "./backend/process-client.js";
import { createIndexCommands } from "./index/index-commands";
import { createProcessIndexRuntimeClient } from "./index/runtime-client";
import { createLocalizationCommands } from "./localization/index.js";
import { createProjectContextResolver } from "./project-context/service.js";
import { createProjectContextCommands } from "./project-context/commands.js";
import { loadQuerySettings } from "./query/settings.js";
import { createCacheCommands } from "./cache/commands.js";
import { createFeedbackCommand } from "./feedback/index.js";
import { createLogCommands } from "./log/command.js";
import { createCliUpdateCommand } from "./update/update-command.js";
import { createRegistryCommands } from "./registry-sources/commands.js";
import { createDismissReminderCommand } from "./reminder/command.js";

export interface CommandOption {
  readonly longFlag: string;
  readonly shortFlag?: string;
  readonly description: string;
  /** Value syntax when the option is present; `required` selects `<value>` over `[value]`. */
  readonly value?: Readonly<{ name: string; required: boolean }>;
  /** Requires callers to provide the option; defaults are therefore not allowed. */
  readonly optionRequired: boolean;
  /** Reserved for framework-owned global options on the root command. */
  readonly behavior?:
    | "help"
    | "json"
    | "debug"
    | "log-level"
    | "store-root"
    | "project-root"
    | "no-project"
    | "cache-root"
    | "version";
  /** Framework option availability; local command options omit this field. */
  readonly scope?: "global" | "root";
  /** Optional command allowlist for a framework global option. */
  readonly appliesTo?: readonly string[];
  /** Framework response metadata with a discoverable data contract. */
  readonly response?: Readonly<{
    command: string;
    resultSchema: JsonSchema;
    textRenderer?: TextRenderer;
  }>;
  readonly defaultValue?: string;
  readonly values?: readonly string[];
  /** Compact invocation hint shown only in Help and generated docs, never in `describe --json`. */
  readonly helpHint?: string;
}

export interface CommandExample {
  /** Optional stable ID referenced by root Help navigation so examples are declared once. */
  readonly id?: string;
  /** Arguments after the command path, shell-escaped when rendered. */
  readonly args: readonly string[];
}

export interface CommandHelp {
  /** Short invocation notes keyed by positional argument name. */
  readonly argumentNotes?: Readonly<Record<string, string>>;
  /** Concise constraints or prerequisites shown in leaf Help and generated docs. */
  readonly notes?: readonly string[];
  /** Minimal copy-pasteable invocation examples for this command. */
  readonly examples?: readonly CommandExample[];
}

export interface PositionalArgument {
  readonly name: string;
  readonly required: boolean;
  readonly variadic?: true;
  readonly values?: readonly string[];
}

export interface CommandDefinition {
  /** Stable dotted command id; dots become nested Commander paths. */
  readonly name: string;
  readonly summary: string;
  readonly positionals: readonly PositionalArgument[];
  readonly options: readonly CommandOption[];
  /** Pure layout override; absent commands use the shared structured text renderer. */
  readonly textRenderer?: TextRenderer;
  /** Validates response `data`; the protocol envelope has its own exported schema. */
  readonly resultSchema: JsonSchema;
  /** Handler errors outside this allowlist are exposed as `runtime.unexpected`. */
  readonly errorCodes: readonly string[];
  /** Must contain framework exits 0 and 2; domain commands may additionally declare 1. */
  readonly exitCodes: readonly number[];
  /** Static presentation metadata for Help and docs; excluded from `describe --json`. */
  readonly help?: CommandHelp;
  readonly handler: CommandHandler;
}

export interface CommandInvocation {
  readonly options: Readonly<Record<string, unknown>>;
  readonly positionals: readonly string[];
  readonly describeCommand: DescribeCommand;
  readonly traceId: TraceId;
  /** Optional command-scoped diagnostic emitter; handlers never own sink I/O. */
  readonly diagnostics?: LogEmitter;
  /** Optional persistent logger for command-owned debug context. */
  readonly log?: import("@lorelum/log").Logger;
  /** Managed local log root; production defaults to the user-level Lorelum root. */
  readonly logDirectory?: string;
  /** Optional invocation-owned document reader; consumers validate their own sections. */
  readonly readConfig?: ConfigReader;
}

export type DescribeCommand = (command?: string) => JsonValue | undefined;

/** Domain result returned to the adapter, which performs the single stdout write. */
export interface CommandResult<T extends JsonValue = JsonValue> {
  readonly data: T;
  /** Defaults to 0. Exit 1 is valid only when declared by the command. */
  readonly exitCode?: 0 | 1;
  /** Optional per-invocation text view; JSON always receives the complete data. */
  readonly textRenderer?: TextRenderer;
}

export type CommandHandler = (
  invocation: CommandInvocation,
) => CommandResult | Promise<CommandResult>;

const frameworkExitCodes = [0, 2] as const;
export const discoveryCommandName = "describe";
const stringSchema: JsonSchema = { type: "string" };
const nullableStringSchema: JsonSchema = { oneOf: [stringSchema, { const: null }] };
const nullableBooleanSchema: JsonSchema = {
  oneOf: [{ type: "boolean" }, { const: null }],
};
const versionResultSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "protocolVersion",
    "backendProtocolVersion",
    "toolVersion",
    "buildIdentity",
    "revision",
    "dirty",
    "buildKind",
  ],
  properties: {
    protocolVersion: { const: protocolVersion },
    backendProtocolVersion: { const: PROTOCOL_VERSION },
    toolVersion: stringSchema,
    buildIdentity: stringSchema,
    revision: nullableStringSchema,
    dirty: nullableBooleanSchema,
    buildKind: { enum: ["compiled", "source"] },
  },
};

const globalOptions: readonly CommandOption[] = [
  {
    longFlag: "--help",
    shortFlag: "-h",
    description: "Show command help (add --json for machine metadata).",
    optionRequired: false,
    behavior: "help",
    scope: "global",
  },
  {
    longFlag: "--json",
    description: "Return the complete JSON protocol envelope.",
    optionRequired: false,
    behavior: "json",
    scope: "global",
  },
  {
    longFlag: "--version",
    shortFlag: "-V",
    description: "Return build info and CLI/Backend protocol versions.",
    optionRequired: false,
    behavior: "version",
    scope: "root",
    response: {
      command: "version",
      resultSchema: versionResultSchema,
      textRenderer: renderVersionText,
    },
  },
  {
    longFlag: "--debug",
    description:
      "Record debug-level local logs for this invocation without changing configuration.",
    optionRequired: false,
    behavior: "debug",
    scope: "global",
  },
  {
    longFlag: "--log-level",
    description: "Set stderr log verbosity.",
    value: { name: "level", required: true },
    optionRequired: false,
    behavior: "log-level",
    scope: "global",
    defaultValue: "error",
    values: logLevels,
  },
  {
    longFlag: "--store-root",
    description: "Use an explicit LocalStore directory instead of the user-level default.",
    value: { name: "path", required: true },
    optionRequired: false,
    behavior: "store-root",
    scope: "global",
  },
  {
    longFlag: "--project-root",
    description: "Use the directory that directly contains .lorelum as the ProjectContext leaf.",
    value: { name: "path", required: true },
    optionRequired: false,
    behavior: "project-root",
    scope: "global",
    appliesTo: ["query", "get", "index.status", "index.build", "index.rebuild", "context.status"],
  },
  {
    longFlag: "--no-project",
    description: "Disable ProjectContext discovery and use only the selected local Store.",
    optionRequired: false,
    behavior: "no-project",
    scope: "global",
    appliesTo: ["query", "get", "index.status", "index.build", "index.rebuild", "context.status"],
  },
  {
    longFlag: "--cache-root",
    description: "Use an explicit user-level directory for derived query artifacts.",
    value: { name: "path", required: true },
    optionRequired: false,
    behavior: "cache-root",
    scope: "global",
    appliesTo: [
      "query",
      "index.status",
      "index.build",
      "index.rebuild",
      "cache.status",
      "cache.prune",
    ],
  },
] as const satisfies readonly CommandOption[];

const positionalDescriptionSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["name", "required"],
  properties: {
    name: stringSchema,
    required: { type: "boolean" },
    variadic: { const: true },
    values: { type: "array", items: stringSchema },
  },
};
const optionResponseDescriptionSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["command", "resultSchema"],
  properties: {
    command: stringSchema,
    resultSchema: { type: "object" },
  },
};
const optionDescriptionSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["name", "description", "required", "scope"],
  properties: {
    name: stringSchema,
    description: stringSchema,
    required: { type: "boolean" },
    scope: { enum: ["command", "global", "root"] },
    behavior: {
      enum: [
        "help",
        "json",
        "debug",
        "log-level",
        "store-root",
        "project-root",
        "no-project",
        "cache-root",
        "version",
      ],
    },
    response: optionResponseDescriptionSchema,
    defaultValue: stringSchema,
    values: { type: "array", items: stringSchema },
  },
};
const commandCapabilityProperties: Readonly<Record<string, JsonSchema>> = {
  usage: stringSchema,
  name: stringSchema,
  summary: stringSchema,
  positionals: { type: "array", items: positionalDescriptionSchema },
  options: { type: "array", items: optionDescriptionSchema },
  resultSchema: { type: "object" },
  errorCodes: { type: "array", items: stringSchema },
  exitCodes: { type: "array", items: { type: "integer" } },
};
const commandCapabilityRequired = [
  "usage",
  "name",
  "summary",
  "positionals",
  "options",
  "resultSchema",
  "errorCodes",
  "exitCodes",
] as const;
const commandCapabilitySchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: commandCapabilityRequired,
  properties: commandCapabilityProperties,
};
const rootCapabilitySchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [...commandCapabilityRequired, "commands"],
  properties: {
    ...commandCapabilityProperties,
    commands: { type: "array", items: commandCapabilitySchema },
  },
};
const discoveryResultSchema: JsonSchema = {
  oneOf: [rootCapabilitySchema, commandCapabilitySchema],
};

const discoveryCommandDefinition = {
  name: discoveryCommandName,
  summary: "Return machine-readable command capabilities.",
  positionals: [{ name: "command", required: false }],
  options: [],
  resultSchema: discoveryResultSchema,
  errorCodes: frameworkErrorCodes,
  exitCodes: [0, 2],
  help: {
    argumentNotes: {
      command:
        "Dotted capability ID such as pack.list; omit to inspect every public command contract.",
    },
    notes: ["Pass --json for machine discovery; run lore describe --json to list all command IDs."],
    examples: [{ args: ["pack.list", "--json"] }, { args: ["--json"] }],
  },
  handler: (invocation) => ({
    data: requireCommandDescription(invocation.describeCommand, invocation.positionals[0]),
  }),
} satisfies CommandDefinition;

/** Root parser metadata is separate because it is not an invokable child command. */
export const rootCommand = snapshotCommandDefinition({
  name: "lore",
  summary: "Engineering knowledge tooling for AI coding agents.",
  positionals: [],
  options: globalOptions,
  resultSchema: rootCapabilitySchema,
  errorCodes: frameworkErrorCodes,
  exitCodes: [0, 2],
  handler: (invocation) => ({ data: requireCommandDescription(invocation.describeCommand) }),
});

/**
 * Ordinary commands that actually consume `--store-root` via `resolveInvocationStorageRoot`.
 * Runtime parsing still accepts `--store-root` globally for compatibility, while Help only
 * advertises it on commands whose behavior depends on the selected Store.
 */
export const storeRootHelpCommands: ReadonlySet<string> = new Set([
  "pack.install",
  "pack.list",
  "pack.outdated",
  "pack.update",
  "pack.remove",
  "pack.migrate",
  "query",
  "get",
  "index.status",
  "index.build",
  "index.rebuild",
  "context.status",
]);

/** Tracks arrays already validated and deeply frozen by `snapshotCommandDefinitions`. */
const validatedRegistrySnapshots = new WeakSet<readonly CommandDefinition[]>();

// Commands in one CLI invocation share the same cheap LocalStore facade and
// default root. Individual operations still open their selected root per call.
const sharedStore = createLocalStore();
const sharedStorageRoot = defaultStorageRoot();
const sharedQueryService = createQueryService({ store: sharedStore });
const sharedProjectContextResolver = createProjectContextResolver(sharedStore);
const sharedListService = createListService({
  store: sharedStore,
  storageRoot: sharedStorageRoot,
});
const sharedInstallServices = {
  store: sharedStore,
  storageRoot: sharedStorageRoot,
  createIndexRuntimeClient: createProcessIndexRuntimeClient,
};

/** Immutable child-command registry used unless a complete replacement is supplied. */
export const commandRegistry = snapshotCommandDefinitions([
  discoveryCommandDefinition,
  createInstallCommand(sharedInstallServices),
  createUpdateCommand(sharedInstallServices),
  createOutdatedCommand(sharedInstallServices),
  createPackMigrateCommand(sharedInstallServices),
  createCliUpdateCommand(),
  ...createRegistryCommands(),
  createDismissReminderCommand(),
  createRemoveCommand({ store: sharedStore, storageRoot: sharedStorageRoot }),
  createGetCommand({
    store: sharedStore,
    storageRoot: sharedStorageRoot,
    resolveProjectContext: sharedProjectContextResolver,
    practiceHints: defaultPracticeHints,
  }),
  ...createProjectContextCommands({
    storageRoot: sharedStorageRoot,
    resolveProjectContext: sharedProjectContextResolver,
  }),
  ...createCacheCommands(),
  ...createLogCommands(),
  createFeedbackCommand(),
  createQueryCommand({
    queryService: sharedQueryService,
    createClient: createProcessSemanticRuntimeClient,
    storageRoot: sharedStorageRoot,
    resolveProjectContext: sharedProjectContextResolver,
    loadSettings: (readConfig) => loadQuerySettings({}, readConfig),
  }),
  createListCommand({ list: sharedListService, storageRoot: sharedStorageRoot }),
  ...createBackendCommands({
    createSupervisor: createProcessBackendSupervisor,
    currentBuildInfo: async () => {
      const { currentBuildInfo } = await import("@lorelum/backend/control");
      return currentBuildInfo(Bun.main, toolVersion);
    },
  }),
  ...createModelCommands({ createClient: createProcessBackendClient }),
  ...createIndexCommands({
    createClient: createProcessBackendClient,
    createRuntimeClient: createProcessIndexRuntimeClient,
    storageRoot: sharedStorageRoot,
  }),
  ...createLocalizationCommands(),
]);

export type KnownCommand = "lore" | (typeof commandRegistry)[number]["name"];

export function describeCommand(
  command?: string,
  definitions: readonly CommandDefinition[] = commandRegistry,
): JsonValue | undefined {
  if (command === "lore" || command === undefined) {
    return {
      ...materializeCommandDefinition(rootCommand, definitions),
      commands: definitions.map((definition) =>
        materializeCommandDefinition(definition, definitions),
      ),
    };
  }

  const definition = definitions.find((candidate) => candidate.name === command);
  return definition === undefined
    ? undefined
    : materializeCommandDefinition(definition, definitions);
}

export function positionalValues(
  definition: CommandDefinition,
  positional: PositionalArgument,
  definitions: readonly CommandDefinition[] = commandRegistry,
): readonly string[] | undefined {
  return definition.name === discoveryCommandName && positional.name === "command"
    ? definitions.map((candidate) => candidate.name)
    : positional.values;
}

export function requireCommandDescription(describe: DescribeCommand, command?: string): JsonValue {
  const description = describe(command);
  if (description === undefined)
    throw invalidInvocationError("Unknown command. Run lore describe --json to list commands.");
  return description;
}

interface CommandOptionDescription {
  readonly name: string;
  readonly description: string;
  readonly required: boolean;
  readonly scope: "command" | "global" | "root";
  readonly behavior?: CommandOption["behavior"];
  readonly response?: Readonly<{ command: string; resultSchema: JsonSchema }>;
  readonly defaultValue?: string;
  readonly values?: readonly string[];
  /** Compact invocation hint shown only in Help and generated docs, never in `describe --json`. */
  readonly helpHint?: string;
}

export interface CommandExample {
  /** Optional stable ID referenced by root Help navigation so examples are declared once. */
  readonly id?: string;
  /** Arguments after the command path, shell-escaped when rendered. */
  readonly args: readonly string[];
}

export interface CommandHelp {
  /** Short invocation notes keyed by positional argument name. */
  readonly argumentNotes?: Readonly<Record<string, string>>;
  /** Concise constraints or prerequisites shown in leaf Help and generated docs. */
  readonly notes?: readonly string[];
  /** Minimal copy-pasteable invocation examples for this command. */
  readonly examples?: readonly CommandExample[];
}

type CommandDescription = Omit<CommandDefinition, "handler" | "options"> & {
  usage: string;
  options: readonly CommandOptionDescription[];
};

function materializeCommandDefinition(
  definition: CommandDefinition,
  definitions: readonly CommandDefinition[],
): CommandDescription {
  const options =
    definition === rootCommand
      ? definition.options
      : [
          ...rootCommand.options.filter((option) => commandOptionAppliesTo(option, definition)),
          ...definition.options,
        ];
  return {
    usage: commandUsage(definition),
    name: definition.name,
    summary: definition.summary,
    positionals: definition.positionals.map((positional) => {
      const values = positionalValues(definition, positional, definitions);
      return { ...positional, ...(values === undefined ? {} : { values }) };
    }),
    options: options.map((option) => ({
      name: commandOptionDeclaration(option),
      description: option.description,
      required: option.optionRequired,
      scope: option.scope ?? "command",
      ...(option.behavior === undefined ? {} : { behavior: option.behavior }),
      ...(option.response === undefined
        ? {}
        : {
            response: {
              command: option.response.command,
              resultSchema: option.response.resultSchema,
            },
          }),
      ...(option.defaultValue === undefined ? {} : { defaultValue: option.defaultValue }),
      ...(option.values === undefined ? {} : { values: [...option.values] }),
    })),
    resultSchema: definition.resultSchema,
    errorCodes: [...definition.errorCodes],
    exitCodes: [...definition.exitCodes],
  };
}

export function snapshotCommandDefinitions(
  definitions: readonly CommandDefinition[],
): readonly CommandDefinition[] {
  if (validatedRegistrySnapshots.has(definitions)) return definitions;
  assertRegistryMetadata(definitions);
  const frozen = Object.freeze(definitions.map(snapshotCommandDefinition));
  validatedRegistrySnapshots.add(frozen);
  return frozen;
}

export function commandOptionKey(option: CommandOption): string {
  const longName = option.longFlag.slice(2);
  return longName.replace(/-([a-z0-9])/g, (_, character: string) => character.toUpperCase());
}

export function commandOptionDeclaration(option: CommandOption): string {
  const flags =
    option.shortFlag === undefined ? option.longFlag : `${option.shortFlag}, ${option.longFlag}`;
  if (option.value === undefined) return flags;
  const value = option.value.required ? `<${option.value.name}>` : `[${option.value.name}]`;
  return `${flags} ${value}`;
}

export function commandOptionAppliesTo(
  option: CommandOption,
  definition: CommandDefinition,
): boolean {
  if (option.scope === "root") return definition === rootCommand;
  return option.appliesTo === undefined || option.appliesTo.includes(definition.name);
}

function snapshotCommandDefinition(definition: CommandDefinition): CommandDefinition {
  assertFrameworkMetadata(definition);
  return Object.freeze({
    ...definition,
    positionals: Object.freeze(
      definition.positionals.map((positional) =>
        Object.freeze({
          ...positional,
          ...(positional.values === undefined
            ? {}
            : { values: Object.freeze([...positional.values]) }),
        }),
      ),
    ),
    options: Object.freeze(
      definition.options.map((option) =>
        Object.freeze({
          ...option,
          ...(option.value === undefined ? {} : { value: Object.freeze({ ...option.value }) }),
          ...(option.response === undefined
            ? {}
            : {
                response: deepFreeze({
                  command: option.response.command,
                  resultSchema: structuredClone(option.response.resultSchema),
                  ...(option.response.textRenderer === undefined
                    ? {}
                    : { textRenderer: option.response.textRenderer }),
                }),
              }),
          ...(option.values === undefined ? {} : { values: Object.freeze([...option.values]) }),
          ...(option.appliesTo === undefined
            ? {}
            : { appliesTo: Object.freeze([...option.appliesTo]) }),
        }),
      ),
    ),
    ...(definition.textRenderer === undefined ? {} : { textRenderer: definition.textRenderer }),
    ...(definition.help === undefined ? {} : { help: freezeCommandHelp(definition.help) }),
    resultSchema: deepFreeze(structuredClone(definition.resultSchema)),
    errorCodes: Object.freeze([...definition.errorCodes]),
    exitCodes: Object.freeze([...definition.exitCodes]),
  });
}

function freezeCommandHelp(help: CommandHelp): CommandHelp {
  return Object.freeze({
    ...(help.argumentNotes === undefined
      ? {}
      : { argumentNotes: Object.freeze({ ...help.argumentNotes }) }),
    ...(help.notes === undefined ? {} : { notes: Object.freeze([...help.notes]) }),
    ...(help.examples === undefined
      ? {}
      : {
          examples: Object.freeze(
            help.examples.map((example) =>
              Object.freeze({
                ...(example.id === undefined ? {} : { id: example.id }),
                args: Object.freeze([...example.args]),
              }),
            ),
          ),
        }),
  });
}

function assertFrameworkMetadata(definition: CommandDefinition): void {
  if (definition.textRenderer !== undefined && typeof definition.textRenderer !== "function") {
    throw new Error(`Command "${definition.name}" declares an invalid text renderer.`);
  }
  if (!/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/.test(definition.name)) {
    throw new Error(`Command name "${definition.name}" must be a dotted kebab-case id.`);
  }
  if (new Set(definition.errorCodes).size !== definition.errorCodes.length) {
    throw new Error(`Command "${definition.name}" declares duplicate error codes.`);
  }
  if (new Set(definition.exitCodes).size !== definition.exitCodes.length) {
    throw new Error(`Command "${definition.name}" declares duplicate exit codes.`);
  }
  if (definition.exitCodes.some((exitCode) => exitCode !== 0 && exitCode !== 1 && exitCode !== 2)) {
    throw new Error(`Command "${definition.name}" declares an unsupported exit code.`);
  }
  if (
    new Set(definition.positionals.map((positional) => positional.name)).size !==
    definition.positionals.length
  ) {
    throw new Error(`Command "${definition.name}" declares duplicate positional names.`);
  }
  if (
    definition.positionals.some(
      (arg, index) => arg.variadic && index !== definition.positionals.length - 1,
    )
  ) {
    throw new Error(`Command "${definition.name}" may only repeat its final positional.`);
  }
  for (const option of definition.options) {
    if (!/^--[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(option.longFlag)) {
      throw new Error(`Command "${definition.name}" declares invalid long option flag.`);
    }
    if (option.shortFlag !== undefined && !/^-[A-Za-z0-9]$/.test(option.shortFlag)) {
      throw new Error(`Command "${definition.name}" declares invalid short option flag.`);
    }
    if (option.value !== undefined && !/^[a-z][a-z0-9-]*$/.test(option.value.name)) {
      throw new Error(`Command "${definition.name}" declares an invalid option value name.`);
    }
    if (
      option.behavior === undefined &&
      (option.scope !== undefined ||
        option.response !== undefined ||
        option.appliesTo !== undefined)
    ) {
      throw new Error(`Command "${definition.name}" option scope and response require a behavior.`);
    }
    if (option.behavior !== undefined && option.scope === undefined) {
      throw new Error(`Command "${definition.name}" framework options must declare a scope.`);
    }
    if (option.appliesTo !== undefined) {
      if (option.scope !== "global" || option.appliesTo.length === 0) {
        throw new Error(`Command "${definition.name}" option applicability is invalid.`);
      }
      if (new Set(option.appliesTo).size !== option.appliesTo.length) {
        throw new Error(`Command "${definition.name}" option applicability has duplicates.`);
      }
    }
    if ((option.behavior === "version") !== (option.response !== undefined)) {
      throw new Error(
        `Command "${definition.name}" version behavior requires exactly one response.`,
      );
    }
    if (
      option.response?.textRenderer !== undefined &&
      typeof option.response.textRenderer !== "function"
    ) {
      throw new Error(
        `Command "${definition.name}" version response declares an invalid text renderer.`,
      );
    }
    if (option.optionRequired && option.defaultValue !== undefined) {
      throw new Error(`Command "${definition.name}" cannot default a required option.`);
    }
    if (
      (option.defaultValue !== undefined || option.values !== undefined) &&
      option.value === undefined
    ) {
      throw new Error(`Command "${definition.name}" option values require a value declaration.`);
    }
    if (option.values !== undefined && option.values.length === 0) {
      throw new Error(`Command "${definition.name}" option choices must not be empty.`);
    }
    if (
      option.defaultValue !== undefined &&
      option.values !== undefined &&
      !option.values.includes(option.defaultValue)
    ) {
      throw new Error(`Command "${definition.name}" option default must be one of its choices.`);
    }
  }
  for (const errorCode of frameworkErrorCodes) {
    if (!definition.errorCodes.includes(errorCode)) {
      throw new Error(`Command "${definition.name}" must declare error code "${errorCode}".`);
    }
  }
  for (const exitCode of frameworkExitCodes) {
    if (!definition.exitCodes.includes(exitCode)) {
      throw new Error(`Command "${definition.name}" must declare exit code ${exitCode}.`);
    }
  }
}

function assertRegistryMetadata(definitions: readonly CommandDefinition[]): void {
  const names = new Set<string>();
  const globalOptionFlags = new Set(rootCommand.options.flatMap(commandOptionFlags));

  for (const definition of definitions) {
    if (definition.name === rootCommand.name) {
      throw new Error(`Command name "${definition.name}" is reserved for the root command.`);
    }
    if (names.has(definition.name)) {
      throw new Error(`Command name "${definition.name}" is declared more than once.`);
    }
    names.add(definition.name);

    const localOptionFlags = new Set<string>();
    for (const option of definition.options) {
      if (option.behavior !== undefined) {
        throw new Error(`Command "${definition.name}" cannot declare framework option behavior.`);
      }
      for (const flag of commandOptionFlags(option)) {
        if (globalOptionFlags.has(flag) || localOptionFlags.has(flag)) {
          throw new Error(`Command "${definition.name}" declares conflicting option "${flag}".`);
        }
        localOptionFlags.add(flag);
      }
    }
  }

  for (const definition of definitions) {
    const hasChild = definitions.some((candidate) =>
      candidate.name.startsWith(`${definition.name}.`),
    );
    if (hasChild && (definition.positionals.length > 0 || definition.options.length > 0)) {
      throw new Error(
        `Command "${definition.name}" cannot combine local arguments with child commands.`,
      );
    }
  }
}

export function commandOptionFlags(option: CommandOption): readonly string[] {
  return option.shortFlag === undefined ? [option.longFlag] : [option.shortFlag, option.longFlag];
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;

  for (const nestedValue of Object.values(value)) {
    deepFreeze(nestedValue);
  }
  return Object.freeze(value);
}

export function positionalDeclaration(positional: PositionalArgument): string {
  return positionalSyntax(positional);
}

function commandUsage(definition: CommandDefinition): string {
  return commandUsageLine(definition.name, definition.positionals);
}
