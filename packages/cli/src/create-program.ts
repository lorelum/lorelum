import type { ConfigReader } from "@lorelum/config";
import { Argument, Command, Option } from "commander";

import { commandHelpInvocation, commandSegments, commandShellPath } from "./command-path.js";
import { writeHelpResponse } from "./help/render.js";
import { renderResult, type OutputFormat, type TextRenderer } from "./output/render.js";
import type { OutputWriter } from "./output/protocol.js";
import {
  commandOptionAppliesTo,
  commandOptionKey,
  commandOptionDeclaration,
  commandRegistry,
  describeCommand,
  discoveryCommandName,
  positionalDeclaration,
  positionalValues,
  type CommandOption,
  type CommandDefinition,
  type DescribeCommand,
  rootCommand,
  snapshotCommandDefinitions,
} from "./registry.js";
import { invalidInvocationError } from "./runtime/errors.js";
import { Logger, logLevels, type LogLevel } from "./runtime/logger.js";
import {
  createTraceId,
  type LogEmitter,
  type Logger as LocalLogger,
  type TraceId,
} from "@lorelum/log";

export interface CliRuntime {
  /** Runtime capabilities are constructed before Commander parses an invocation. */
  readonly logger: Logger;
  /** Persistent generic local logger; stderr presentation stays on `logger`. */
  readonly log?: LocalLogger;
  readonly diagnostics?: LogEmitter;
  readonly logDirectory?: string;
  /** Shared lazy document snapshot for this invocation's config consumers. */
  readonly readConfig?: ConfigReader;
}

/** Internal callbacks that let `run` own selected-command and process-exit state. */
export interface ProgramLifecycle {
  selectCommand(definition: CommandDefinition): void;
  setExitCode(code: 1): void;
  /** Optional local sidecar; it must never wait for release-network work. */
  updateNotice?(
    command: string,
    format: OutputFormat,
    options: Readonly<Record<string, unknown>>,
  ): Promise<string | undefined>;
}

/** Builds a parser from one complete registry snapshot; `run` owns failure rendering. */
export function createProgram(
  runtime: CliRuntime,
  output: OutputWriter,
  lifecycle: ProgramLifecycle,
  registryDefinitions: readonly CommandDefinition[] = commandRegistry,
  outputFormat: OutputFormat = "text",
  traceId: TraceId = createTraceId(),
): Command {
  const registry = snapshotCommandDefinitions(registryDefinitions);
  const describeFromRegistry: DescribeCommand = (command) => describeCommand(command, registry);
  const program = new Command();

  program
    .name(rootCommand.name)
    .description(rootCommand.summary)
    .helpOption(false)
    .helpCommand(false)
    .configureOutput({ writeErr: () => undefined, writeOut: () => undefined })
    .exitOverride()
    .hook("preAction", () => {
      runtime.logger.setLevel(parsedLogLevel(program));
    })
    .action(() =>
      executeCommand(
        rootCommand,
        program,
        [],
        output,
        lifecycle,
        registry,
        describeFromRegistry,
        discoveryCommandName,
        outputFormat,
        traceId,
        runtime.diagnostics,
        runtime.log,
        runtime.logDirectory,
        runtime.readConfig,
      ),
    );

  for (const option of rootCommand.options) {
    program.addOption(toCommanderOption(option, rootCommand.name));
  }

  const commands = new Map<string, Command>();
  for (const definition of registry) {
    const command = commandForDefinition(program, commands, definition);
    command.description(definition.summary);
    for (const positional of definition.positionals) {
      const argument = new Argument(positionalDeclaration(positional));
      const values = positionalValues(definition, positional, registry);
      if (values !== undefined) {
        argument.choices([...values]).argParser<string | string[]>((value, previous) => {
          if (!values.includes(value))
            throw invalidChoiceError(`<${positional.name}>`, values, definition.name);
          if (positional.variadic) {
            const collected = Array.isArray(previous) ? previous : [];
            collected.push(value);
            return collected;
          }
          return value;
        });
      }
      command.addArgument(argument);
    }
    for (const option of definition.options) {
      command.addOption(toCommanderOption(option, definition.name));
    }
    command.action(async (...arguments_: unknown[]) => {
      const commandInstance = arguments_.at(-1);
      if (!(commandInstance instanceof Command)) {
        throw new Error("Commander did not provide the command context.");
      }
      await executeCommand(
        definition,
        commandInstance,
        arguments_
          .slice(0, definition.positionals.length)
          .flatMap((value, index) =>
            definition.positionals[index]?.variadic && Array.isArray(value)
              ? (value as string[])
              : typeof value === "string"
                ? [value]
                : [],
          ),
        output,
        lifecycle,
        registry,
        describeFromRegistry,
        definition.name,
        outputFormat,
        traceId,
        runtime.diagnostics,
        runtime.log,
        runtime.logDirectory,
        runtime.readConfig,
      );
    });
  }

  return program;
}

async function executeCommand(
  definition: CommandDefinition,
  command: Command,
  positionals: string[],
  output: OutputWriter,
  lifecycle: ProgramLifecycle,
  definitions: readonly CommandDefinition[],
  describeFromRegistry: DescribeCommand,
  responseCommand: string,
  outputFormat: OutputFormat,
  traceId: TraceId,
  diagnostics: LogEmitter | undefined,
  log: LocalLogger | undefined,
  logDirectory: string | undefined,
  readConfig: ConfigReader | undefined,
): Promise<void> {
  lifecycle.selectCommand(definition);
  const parsedOptions = command.optsWithGlobals();
  const helpOption = enabledFrameworkOption(parsedOptions, definition, "help");
  const versionOption = enabledFrameworkOption(parsedOptions, definition, "version");

  if (helpOption !== undefined && versionOption !== undefined) {
    throw invalidInvocationError("Use --help or --version, not both.");
  }
  if (versionOption !== undefined) {
    const response = versionOption.response;
    if (response === undefined) throw new Error("The version registry response is missing.");
    const { createVersionData } = await import("./version.js");
    renderResult(output, outputFormat, {
      kind: "success",
      command: response.command,
      data: await createVersionData(import.meta.path),
      ...(response.textRenderer === undefined ? {} : { textRenderer: response.textRenderer }),
      diagnostics: { traceId },
    });
    return;
  }
  assertApplicableFrameworkOptions(parsedOptions, definition);
  if (helpOption !== undefined) {
    writeHelpResponse(
      output,
      outputFormat,
      definition === rootCommand ? { kind: "root" } : { kind: "command", definition },
      definitions,
      traceId,
    );
    return;
  }
  if (definition === rootCommand && outputFormat === "text") {
    writeHelpResponse(output, "text", { kind: "root" }, definitions, traceId);
    return;
  }
  for (const option of definition.options) {
    if (option.optionRequired && parsedOptions[commandOptionKey(option)] === undefined) {
      throw invalidInvocationError(
        `${option.longFlag} is required for lore ${commandShellPath(definition.name)}.`,
      );
    }
  }

  const result = await definition.handler({
    options: parsedOptions,
    positionals,
    describeCommand: describeFromRegistry,
    traceId,
    ...(diagnostics === undefined ? {} : { diagnostics }),
    ...(log === undefined ? {} : { log }),
    ...(logDirectory === undefined ? {} : { logDirectory }),
    ...(readConfig === undefined ? {} : { readConfig }),
  });
  const exitCode = result.exitCode ?? 0;
  if (!definition.exitCodes.includes(exitCode)) {
    throw new Error(`Command "${definition.name}" returned undeclared exit code ${exitCode}.`);
  }
  const textRenderer = result.textRenderer ?? definition.textRenderer;
  const notice =
    exitCode === 0
      ? await lifecycle.updateNotice?.(definition.name, outputFormat, parsedOptions)
      : undefined;
  const noticeRenderer =
    outputFormat === "text" && notice !== undefined
      ? (data: Parameters<TextRenderer>[0], fallback: Parameters<TextRenderer>[1]) =>
          `${(textRenderer ?? fallback)(data, fallback).trimEnd()}\n\n${notice}`
      : textRenderer;
  renderResult(output, outputFormat, {
    kind: "success",
    command: responseCommand,
    data: result.data,
    ...(noticeRenderer === undefined ? {} : { textRenderer: noticeRenderer }),
    diagnostics: { traceId },
  });
  if (exitCode === 1) lifecycle.setExitCode(1);
}

function assertApplicableFrameworkOptions(
  parsedOptions: Record<string, unknown>,
  definition: CommandDefinition,
): void {
  for (const option of rootCommand.options) {
    if (option.scope !== "global" || parsedOptions[commandOptionKey(option)] === undefined) {
      continue;
    }
    if (!commandOptionAppliesTo(option, definition))
      throw invalidInvocationError(
        `${option.longFlag} is not available for lore ${commandShellPath(definition.name)}.`,
      );
  }
}

function commandForDefinition(
  program: Command,
  commands: Map<string, Command>,
  definition: CommandDefinition,
): Command {
  const segments = commandSegments(definition.name);

  let parent = program;
  for (let index = 0; index < segments.length; index += 1) {
    const path = segments.slice(0, index + 1).join(".");
    let command = commands.get(path);
    if (command === undefined) {
      command = parent.command(segments[index]!).helpOption(false).helpCommand(false);
      commands.set(path, command);
    }
    parent = command;
  }
  return parent;
}

function toCommanderOption(option: CommandDefinition["options"][number], command: string): Option {
  const commanderOption = new Option(commandOptionDeclaration(option), option.description);
  if (option.values !== undefined) {
    const values = option.values;
    commanderOption.choices([...values]).argParser((value: string) => {
      if (!values.includes(value)) throw invalidChoiceError(option.longFlag, values, command);
      return value;
    });
  }
  if (option.defaultValue !== undefined) commanderOption.default(option.defaultValue);
  return commanderOption;
}

function invalidChoiceError(subject: string, values: readonly string[], command: string) {
  const choices = values.join(", ");
  if (choices.length <= 180)
    return invalidInvocationError(`${subject} must be one of: ${choices}.`);
  const guidance =
    command === discoveryCommandName ? "lore describe --json" : commandHelpInvocation(command);
  return invalidInvocationError(
    `${subject} must be an allowed value. Run ${guidance} to see valid choices.`,
  );
}

const frameworkOptionsByBehavior: ReadonlyMap<
  NonNullable<CommandOption["behavior"]>,
  CommandOption
> = new Map(
  rootCommand.options
    .filter(
      (option): option is CommandOption & { behavior: NonNullable<CommandOption["behavior"]> } =>
        option.behavior !== undefined,
    )
    .map((option) => [option.behavior, option]),
);

function frameworkOption(behavior: NonNullable<CommandOption["behavior"]>): CommandOption {
  const option = frameworkOptionsByBehavior.get(behavior);
  if (option === undefined) throw new Error(`The ${behavior} registry option is missing.`);
  return option;
}

function enabledFrameworkOption(
  parsedOptions: Record<string, unknown>,
  definition: CommandDefinition,
  behavior: NonNullable<CommandOption["behavior"]>,
): CommandOption | undefined {
  const option = frameworkOption(behavior);
  if (parsedOptions[commandOptionKey(option)] !== true) return undefined;
  if (!commandOptionAppliesTo(option, definition))
    throw invalidInvocationError(
      `${option.longFlag} is not available for lore ${commandShellPath(definition.name)}.`,
    );
  return option;
}

function parsedLogLevel(command: Command): LogLevel {
  const option = frameworkOption("log-level");
  const value = command.optsWithGlobals()[commandOptionKey(option)];
  if (typeof value !== "string" || !logLevels.includes(value as LogLevel)) {
    throw new Error("The log-level registry option is missing or invalid.");
  }
  return value as LogLevel;
}
