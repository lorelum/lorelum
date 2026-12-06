import { commandSegments } from "../command-path.js";
import {
  commandOptionAppliesTo,
  commandOptionFlags,
  rootCommand,
  type CommandDefinition,
  type CommandOption,
} from "../registry.js";
import type { OutputFormat } from "./render.js";

export type HelpTarget =
  | Readonly<{ kind: "root" }>
  | Readonly<{ kind: "group"; prefix: string }>
  | Readonly<{ kind: "command"; definition: CommandDefinition }>;

export interface OutputFormatSelection {
  readonly commandName: string | "unknown";
  readonly format: OutputFormat;
  readonly debugRequested: boolean;
  readonly logLevel?: string;
  readonly helpTarget?: HelpTarget;
  readonly helpRequested: boolean;
  readonly canShortCircuitHelp: boolean;
  readonly groupJsonRequested: boolean;
  readonly definition?: CommandDefinition;
  readonly response?: NonNullable<CommandOption["response"]>;
}

interface ParsedOption {
  readonly flag: string;
  readonly hasInlineValue: boolean;
  readonly inlineValue: string;
}

interface PathResolution {
  readonly definition?: CommandDefinition;
  readonly groupPrefix?: string;
  readonly hasAnyWord: boolean;
}

const rootOptionMap = buildOptionMap(rootCommand.options);
const helpFlagSet = frameworkFlagSet("help");
const debugFlagSet = frameworkFlagSet("debug");
const versionOption = rootCommand.options.find((option) => option.behavior === "version");
const versionFlagSet = frameworkFlagSet("version");

/**
 * Resolves output format, root response, and Help target before Commander parses argv.
 * Uses one path-matching pass followed by one option scan so flag rules stay consistent.
 */
export function resolveOutputFormat(
  arguments_: readonly string[],
  definitions: readonly CommandDefinition[],
): OutputFormatSelection {
  const path = resolvePath(arguments_, definitions);
  const definition =
    path.definition ??
    (path.hasAnyWord || path.groupPrefix !== undefined ? undefined : rootCommand);
  const optionMap =
    definition === undefined || definition === rootCommand
      ? rootOptionMap
      : buildOptionMap([
          ...rootCommand.options.filter((option) => commandOptionAppliesTo(option, definition)),
          ...definition.options,
        ]);

  let jsonRequested = false;
  let debugRequested = false;
  let helpRequested = false;
  let versionRequested = false;
  let hasUnexpectedHelpArgs = false;
  let logLevel: string | undefined;
  let wordCount = 0;

  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index]!;
    if (argument === "--") {
      if (index < arguments_.length - 1) hasUnexpectedHelpArgs = true;
      break;
    }
    const parsed = parseOption(argument);
    if (parsed !== undefined) {
      if (parsed.flag === "--json" && !parsed.hasInlineValue) jsonRequested = true;
      if (debugFlagSet.has(parsed.flag) && !parsed.hasInlineValue) debugRequested = true;
      if (helpFlagSet.has(parsed.flag) && !parsed.hasInlineValue) helpRequested = true;
      if (versionFlagSet.has(parsed.flag) && !parsed.hasInlineValue) versionRequested = true;

      const matchedOption = optionMap.get(parsed.flag);
      if (matchedOption === undefined) {
        hasUnexpectedHelpArgs = true;
        continue;
      }
      if (matchedOption.value !== undefined) {
        let value: string | undefined;
        if (parsed.hasInlineValue) {
          if (parsed.inlineValue.length === 0) {
            hasUnexpectedHelpArgs = true;
          } else {
            value = parsed.inlineValue;
          }
        } else if (index + 1 >= arguments_.length) {
          hasUnexpectedHelpArgs = true;
        } else {
          index += 1;
          value = arguments_[index]!;
        }
        if (value !== undefined) {
          if (matchedOption.values !== undefined && !matchedOption.values.includes(value)) {
            hasUnexpectedHelpArgs = true;
          } else if (matchedOption.behavior === "log-level") {
            logLevel = value;
          }
        }
      } else if (parsed.hasInlineValue) {
        hasUnexpectedHelpArgs = true;
      }
      continue;
    }
    wordCount += 1;
  }

  const response =
    definition === rootCommand && versionRequested ? versionOption?.response : undefined;
  const format: OutputFormat = jsonRequested ? "json" : "text";
  const helpTarget = selectHelpTarget(definition, path.groupPrefix);
  const expectedWords =
    helpTarget?.kind === "command"
      ? commandSegments(helpTarget.definition.name).length
      : helpTarget?.kind === "group"
        ? commandSegments(helpTarget.prefix).length
        : 0;
  const cleanHelpInvocation =
    helpRequested && !versionRequested && !hasUnexpectedHelpArgs && wordCount === expectedWords;

  return {
    commandName: response?.command ?? definition?.name ?? "unknown",
    format,
    debugRequested,
    ...(logLevel === undefined ? {} : { logLevel }),
    ...(helpTarget === undefined ? {} : { helpTarget }),
    helpRequested,
    canShortCircuitHelp:
      cleanHelpInvocation &&
      helpTarget !== undefined &&
      (helpTarget.kind !== "group" || format === "text"),
    groupJsonRequested: cleanHelpInvocation && helpTarget?.kind === "group" && format === "json",
    ...(definition === undefined ? {} : { definition }),
    ...(response === undefined ? {} : { response }),
  };
}

function selectHelpTarget(
  definition: CommandDefinition | undefined,
  groupPrefix: string | undefined,
): HelpTarget | undefined {
  if (definition === rootCommand) return { kind: "root" };
  if (definition !== undefined) return { kind: "command", definition };
  if (groupPrefix !== undefined) return { kind: "group", prefix: groupPrefix };
  return undefined;
}

function resolvePath(
  arguments_: readonly string[],
  definitions: readonly CommandDefinition[],
): PathResolution {
  const indexed = definitions.map((definition) => ({
    definition,
    segments: commandSegments(definition.name),
  }));
  const words: string[] = [];
  let matchedDefinition: CommandDefinition | undefined;
  let matchedGroupPrefix: string | undefined;

  for (let index = 0; index < arguments_.length; index += 1) {
    const argument = arguments_[index]!;
    if (argument === "--") break;
    const parsed = parseOption(argument);
    if (parsed !== undefined) {
      if (!parsed.hasInlineValue && rootOptionMap.get(parsed.flag)?.value !== undefined) index += 1;
      continue;
    }
    words.push(argument);
    const exact = indexed.find((entry) => segmentsEqual(entry.segments, words));
    const hasChildren = indexed.some(
      (entry) => entry.segments.length > words.length && segmentsPrefix(entry.segments, words),
    );
    if (exact !== undefined) {
      matchedDefinition = exact.definition;
      matchedGroupPrefix = undefined;
      if (!hasChildren) break;
      continue;
    }
    if (hasChildren) {
      matchedGroupPrefix = words.join(".");
      continue;
    }
    // If we only matched a group prefix so far and the next word is not a valid child,
    // clear the group match so `lore pack unknown --help` fails as an invalid command path.
    if (matchedDefinition === undefined) {
      matchedGroupPrefix = undefined;
    }
    break;
  }

  return {
    ...(matchedDefinition === undefined ? {} : { definition: matchedDefinition }),
    ...(matchedGroupPrefix === undefined ? {} : { groupPrefix: matchedGroupPrefix }),
    hasAnyWord: words.length > 0,
  };
}

function segmentsEqual(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function segmentsPrefix(segments: readonly string[], prefix: readonly string[]): boolean {
  if (segments.length < prefix.length) return false;
  for (let index = 0; index < prefix.length; index += 1) {
    if (segments[index] !== prefix[index]) return false;
  }
  return true;
}

function buildOptionMap(options: readonly CommandOption[]): ReadonlyMap<string, CommandOption> {
  const map = new Map<string, CommandOption>();
  for (const option of options) {
    for (const flag of commandOptionFlags(option)) map.set(flag, option);
  }
  return map;
}

function frameworkFlagSet(behavior: NonNullable<CommandOption["behavior"]>): ReadonlySet<string> {
  const option = rootCommand.options.find((candidate) => candidate.behavior === behavior);
  return new Set(option === undefined ? [] : commandOptionFlags(option));
}

function parseOption(argument: string): ParsedOption | undefined {
  if (!argument.startsWith("-") || argument === "-") return undefined;
  const separator = argument.indexOf("=");
  return separator === -1
    ? { flag: argument, hasInlineValue: false, inlineValue: "" }
    : {
        flag: argument.slice(0, separator),
        hasInlineValue: true,
        inlineValue: argument.slice(separator + 1),
      };
}
