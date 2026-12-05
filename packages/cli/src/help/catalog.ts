import {
  commandSegments,
  commandShellPath,
  commandUsageLine,
  positionalSyntax,
} from "../command-path.js";
import {
  commandOptionAppliesTo,
  commandOptionDeclaration,
  discoveryCommandName,
  rootCommand,
  storeRootHelpCommands,
  type CommandDefinition,
  type CommandOption,
} from "../registry.js";
import {
  cliDocsMarkdownUrl,
  groupSummaries,
  hiddenFromRootCommands,
  rootExampleIds,
  rootNavigationSections,
  type RootSectionId,
} from "./navigation.js";

export interface HelpMenuEntry {
  readonly label: string;
  readonly summary: string;
  readonly kind: "command" | "group";
  readonly targetId: string;
}

export interface RootHelpSectionView {
  readonly id: RootSectionId;
  readonly title: string;
  readonly titleZh: string;
  readonly entries: readonly HelpMenuEntry[];
}

export interface RootHelpView {
  readonly usage: string;
  readonly sections: readonly RootHelpSectionView[];
  readonly examples: readonly string[];
  readonly docsUrl: string;
}

export interface GroupHelpView {
  readonly prefix: string;
  readonly shellPath: string;
  readonly usage: string;
  readonly summary?: string;
  readonly entries: readonly HelpMenuEntry[];
}

export interface HelpArgumentView {
  readonly syntax: string;
  readonly name: string;
  readonly required: boolean;
  readonly detail?: string;
}

export interface HelpOptionView {
  readonly syntax: string;
  readonly longFlag: string;
  readonly shortFlag?: string;
  readonly required: boolean;
  readonly description: string;
  readonly detail: string;
  readonly defaultValue?: string;
  readonly values?: readonly string[];
}

export interface CommandHelpView {
  readonly id: string;
  readonly shellPath: string;
  readonly usage: string;
  readonly summary: string;
  readonly visibility: "public" | "host-internal";
  readonly arguments: readonly HelpArgumentView[];
  readonly commandOptions: readonly HelpOptionView[];
  readonly contextOptions: readonly HelpOptionView[];
  readonly notes: readonly string[];
  readonly examples: readonly string[];
  readonly contractCommand: string;
}

export interface HelpCatalog {
  readonly root: RootHelpView;
  readonly globalOptions: readonly HelpOptionView[];
  readonly groups: readonly GroupHelpView[];
  readonly commands: readonly CommandHelpView[];
}

const contextOptionBehaviors: ReadonlySet<NonNullable<CommandOption["behavior"]>> = new Set([
  "store-root",
  "project-root",
  "no-project",
  "cache-root",
]);

/** Formats one shell command invocation with safe quoting shared by CLI Help and docs generation. */
export function formatShellExample(commandId: string, args: readonly string[]): string {
  const parts = ["lore", ...commandSegments(commandId), ...args.map(formatShellArgument)];
  return parts.join(" ");
}

function formatShellArgument(argument: string): string {
  if (/^[A-Za-z0-9_./:@+<>=-]+$/.test(argument)) return argument;
  return `"${argument.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("$", "\\$").replaceAll("`", "\\`")}"`;
}

/** Projects the root menu view from `definitions` without constructing JSON discovery schemas. */
export function rootHelpView(definitions: readonly CommandDefinition[]): RootHelpView {
  const byName = new Map(definitions.map((definition) => [definition.name, definition]));
  const visibleDefinitions = definitions.filter(
    (definition) => !hiddenFromRootCommands.has(definition.name),
  );
  const coveredGroups = new Set<string>();
  const shownCommands = new Set<string>();
  const shownTopLevels = new Set<string>();
  const sections: RootHelpSectionView[] = [];

  for (const section of rootNavigationSections) {
    const entries: HelpMenuEntry[] = [];
    for (const entry of section.entries) {
      if (entry.kind === "command") {
        const definition = byName.get(entry.id);
        if (definition === undefined) continue;
        const segments = commandSegments(definition.name);
        shownCommands.add(definition.name);
        shownTopLevels.add(segments[0]!);
        entries.push({
          label: commandShellPath(definition.name),
          summary: entry.summary ?? shortSummary(definition.summary),
          kind: "command",
          targetId: definition.name,
        });
      } else {
        const hasChild = visibleDefinitions.some(
          (candidate) => commandSegments(candidate.name)[0] === entry.prefix,
        );
        if (!hasChild) continue;
        coveredGroups.add(entry.prefix);
        entries.push({
          label: `${commandShellPath(entry.prefix)} <command>`,
          summary: entry.summary,
          kind: "group",
          targetId: entry.prefix,
        });
      }
    }
    if (entries.length > 0) {
      sections.push({
        id: section.id,
        title: section.title,
        titleZh: section.titleZh,
        entries,
      });
    }
  }

  // Ensure any new non-hidden public command (including a new sibling of a curated leaf)
  // is always reachable from root under Advanced.
  const unmappedByTopLevel = new Map<string, CommandDefinition[]>();
  for (const definition of visibleDefinitions) {
    const topLevel = commandSegments(definition.name)[0]!;
    if (coveredGroups.has(topLevel) || shownCommands.has(definition.name)) continue;
    const list = unmappedByTopLevel.get(topLevel) ?? [];
    list.push(definition);
    unmappedByTopLevel.set(topLevel, list);
  }
  if (unmappedByTopLevel.size > 0) {
    const extraEntries: HelpMenuEntry[] = [];
    for (const [topLevel, groupCommands] of unmappedByTopLevel) {
      if (groupCommands.length === 1 && !shownTopLevels.has(topLevel)) {
        const only = groupCommands[0]!;
        extraEntries.push({
          label: commandShellPath(only.name),
          summary: shortSummary(only.summary),
          kind: "command",
          targetId: only.name,
        });
      } else {
        extraEntries.push({
          label: `${topLevel} <command>`,
          summary: groupSummaries[topLevel] ?? `Manage ${topLevel} commands`,
          kind: "group",
          targetId: topLevel,
        });
      }
    }
    const advancedIndex = sections.findIndex((section) => section.id === "advanced");
    if (advancedIndex >= 0) {
      const advanced = sections[advancedIndex]!;
      sections[advancedIndex] = {
        ...advanced,
        entries: [...advanced.entries, ...extraEntries],
      };
    } else {
      sections.push({
        id: "advanced",
        title: "Advanced",
        titleZh: "进阶管理",
        entries: extraEntries,
      });
    }
  }

  return {
    usage: "lore <command> [options]",
    sections,
    examples: resolveRootExamples(definitions),
    docsUrl: cliDocsMarkdownUrl,
  };
}

/** Projects direct children for a valid command namespace prefix such as `pack` or `backend.lease`. */
export function groupHelpView(
  prefix: string,
  definitions: readonly CommandDefinition[],
): GroupHelpView | undefined {
  const prefixSegments = commandSegments(prefix);
  const directEntries = new Map<string, HelpMenuEntry>();

  for (const definition of definitions) {
    const segments = commandSegments(definition.name);
    if (segments.length <= prefixSegments.length) continue;
    if (!prefixSegments.every((segment, index) => segments[index] === segment)) continue;

    const childSegment = segments[prefixSegments.length]!;
    const childId = `${prefix}.${childSegment}`;
    if (segments.length === prefixSegments.length + 1) {
      directEntries.set(childId, {
        label: childSegment,
        summary: shortSummary(definition.summary),
        kind: "command",
        targetId: definition.name,
      });
    } else if (!directEntries.has(childId)) {
      directEntries.set(childId, {
        label: `${childSegment} <command>`,
        summary: groupSummaries[childId] ?? `Manage ${commandShellPath(childId)} commands`,
        kind: "group",
        targetId: childId,
      });
    }
  }

  if (directEntries.size === 0) return undefined;
  const shellPath = commandShellPath(prefix);
  const summary = groupSummaries[prefix];
  return {
    prefix,
    shellPath,
    usage: `lore ${shellPath} <command> [options]`,
    ...(summary === undefined ? {} : { summary }),
    entries: [...directEntries.values()],
  };
}

/** Projects one executable command's Help facts without touching runtime state or JSON schemas. */
export function commandHelpView(
  definition: CommandDefinition,
  _definitions: readonly CommandDefinition[],
): CommandHelpView {
  const shellPath = commandShellPath(definition.name);
  const usageBase = commandUsageLine(definition.name, definition.positionals);
  const argumentsView: HelpArgumentView[] = definition.positionals.map((positional) => {
    const note = definition.help?.argumentNotes?.[positional.name];
    const valuesNote =
      definition.name === discoveryCommandName
        ? undefined
        : positional.values !== undefined
          ? `Allowed values: ${positional.values.join(", ")}.`
          : undefined;
    const detail = [note, valuesNote]
      .filter((part): part is string => part !== undefined)
      .join(" ");
    return {
      syntax: positionalSyntax(positional),
      name: positional.name,
      required: positional.required,
      ...(detail.length > 0 ? { detail } : {}),
    };
  });

  const commandOptions = definition.options.map(toHelpOptionView);
  const contextOptions = rootCommand.options
    .filter((option) => isContextOptionFor(option, definition))
    .map(toHelpOptionView);

  const examples = (definition.help?.examples ?? []).map((example) =>
    formatShellExample(definition.name, example.args),
  );

  return {
    id: definition.name,
    shellPath,
    usage: `lore ${usageBase} [options]`,
    summary: definition.summary,
    visibility: hiddenFromRootCommands.has(definition.name) ? "host-internal" : "public",
    arguments: argumentsView,
    commandOptions,
    contextOptions,
    notes: [...(definition.help?.notes ?? [])],
    examples,
    contractCommand: `lore describe ${definition.name} --json`,
  };
}

/** Projects the full static Help catalog shared by CLI rendering and docs generation. */
export function buildHelpCatalog(definitions: readonly CommandDefinition[]): HelpCatalog {
  const groupPrefixes = collectGroupPrefixes(definitions);
  const groups = groupPrefixes
    .map((prefix) => groupHelpView(prefix, definitions))
    .filter((view): view is GroupHelpView => view !== undefined);

  return {
    root: rootHelpView(definitions),
    globalOptions: rootCommand.options.map(toHelpOptionView),
    groups,
    commands: definitions.map((definition) => commandHelpView(definition, definitions)),
  };
}

function isContextOptionFor(option: CommandOption, definition: CommandDefinition): boolean {
  if (option.behavior === undefined || !contextOptionBehaviors.has(option.behavior)) return false;
  if (option.behavior === "store-root") return storeRootHelpCommands.has(definition.name);
  return commandOptionAppliesTo(option, definition);
}

function toHelpOptionView(option: CommandOption): HelpOptionView {
  const syntax = commandOptionDeclaration(option);
  const detail = formatOptionDetail(option);
  return {
    syntax,
    longFlag: option.longFlag,
    ...(option.shortFlag === undefined ? {} : { shortFlag: option.shortFlag }),
    required: option.optionRequired,
    description: option.description,
    detail,
    ...(option.defaultValue === undefined ? {} : { defaultValue: option.defaultValue }),
    ...(option.values === undefined ? {} : { values: [...option.values] }),
  };
}

function formatOptionDetail(option: CommandOption): string {
  const parts: string[] = [];
  if (option.optionRequired) parts.push("Required.");

  if (option.values !== undefined && option.values.length > 0) {
    const formattedValues = option.values
      .map((value) => (value === option.defaultValue ? `${value} (default)` : value))
      .join(", ");
    if (option.helpHint !== undefined) {
      parts.push(`${formattedValues}; ${option.helpHint}`);
    } else {
      parts.push(option.description);
      if (!option.description.includes(option.values.join(" | "))) {
        parts.push(`Values: ${option.values.join(" | ")}.`);
      }
      if (option.defaultValue !== undefined) parts.push(`Default: ${option.defaultValue}.`);
    }
    return parts.join(" ");
  }

  if (option.helpHint !== undefined) {
    parts.push(
      option.defaultValue === undefined
        ? option.helpHint
        : `${option.helpHint} (default: ${option.defaultValue})`,
    );
    return parts.join(" ");
  }

  parts.push(option.description);
  if (option.defaultValue !== undefined) {
    parts.push(`Default: ${option.defaultValue}.`);
  }
  return parts.join(" ");
}

function resolveRootExamples(definitions: readonly CommandDefinition[]): readonly string[] {
  const byId = new Map<string, string>();
  for (const definition of definitions) {
    for (const example of definition.help?.examples ?? []) {
      if (example.id !== undefined) {
        byId.set(example.id, formatShellExample(definition.name, example.args));
      }
    }
  }
  return rootExampleIds
    .map((id) => byId.get(id))
    .filter((example): example is string => example !== undefined);
}

function collectGroupPrefixes(definitions: readonly CommandDefinition[]): readonly string[] {
  const prefixes: string[] = [];
  const seen = new Set<string>();
  for (const definition of definitions) {
    const segments = commandSegments(definition.name);
    for (let depth = 1; depth < segments.length; depth += 1) {
      const prefix = segments.slice(0, depth).join(".");
      if (!seen.has(prefix)) {
        seen.add(prefix);
        prefixes.push(prefix);
      }
    }
  }
  return prefixes;
}

function shortSummary(summary: string): string {
  const firstSentence = summary.split(/\.\s+/)[0] ?? summary;
  return firstSentence.endsWith(".") ? firstSentence.slice(0, -1) : firstSentence;
}
