import type { TraceId } from "@lorelum/log";
import type { HelpTarget } from "../output/format-selection.js";
import type { OutputWriter } from "../output/protocol.js";
import { renderResult, type OutputFormat } from "../output/render.js";
import {
  describeCommand,
  discoveryCommandName,
  requireCommandDescription,
  type CommandDefinition,
} from "../registry.js";
import { commandHelpView, groupHelpView, rootHelpView, type HelpMenuEntry } from "./catalog.js";

/** Renders compact, runnable terminal Help for root, namespace group, or leaf command targets. */
export function renderHelpText(
  target: HelpTarget,
  definitions: readonly CommandDefinition[],
): string {
  if (target.kind === "root") return renderRootHelp(definitions);
  if (target.kind === "group") return renderGroupHelp(target.prefix, definitions);
  return renderCommandHelp(target.definition, definitions);
}

/** Single output boundary for static text Help and full JSON discovery Help responses. */
export function writeHelpResponse(
  out: OutputWriter,
  format: OutputFormat,
  target: HelpTarget,
  definitions: readonly CommandDefinition[],
  traceId: TraceId,
): void {
  if (format === "text") {
    const text = renderHelpText(target, definitions);
    out.write(text.endsWith("\n") ? text : `${text}\n`);
    return;
  }
  if (target.kind === "group") {
    throw new Error(`Command group "${target.prefix}" has no JSON Help contract.`);
  }
  const commandId = target.kind === "root" ? undefined : target.definition.name;
  renderResult(out, "json", {
    kind: "success",
    command: discoveryCommandName,
    data: requireCommandDescription((id) => describeCommand(id, definitions), commandId),
    diagnostics: { traceId },
  });
}

function renderRootHelp(definitions: readonly CommandDefinition[]): string {
  const view = rootHelpView(definitions);
  const allEntries = view.sections.flatMap((section) => section.entries);
  const labelWidth = maxLabelWidth(allEntries);
  const blocks: string[] = [`Usage: ${view.usage}`];

  for (const section of view.sections) {
    const lines = [
      `${section.title}:`,
      ...section.entries.map((entry) => formatRow(entry.label, entry.summary, labelWidth)),
    ];
    blocks.push(lines.join("\n"));
  }

  if (view.examples.length > 0) {
    blocks.push(["Examples:", ...view.examples.map((example) => `  ${example}`)].join("\n"));
  }

  blocks.push(
    [
      "Run `lore <command> --help` for options (e.g. `lore query --help`, `lore pack --help`).",
      "Global: --json, --debug, --log-level <level>, --store-root <path> · Version: `lore --version`",
      `Contract: \`lore describe <id> --json\` · Docs: ${view.docsUrl}`,
    ].join("\n"),
  );

  return blocks.join("\n\n");
}

function renderGroupHelp(prefix: string, definitions: readonly CommandDefinition[]): string {
  const view = groupHelpView(prefix, definitions);
  if (view === undefined) throw new Error(`Unknown command group "${prefix}".`);

  const labelWidth = maxLabelWidth(view.entries);
  const heading =
    view.summary === undefined ? `Usage: ${view.usage}` : `Usage: ${view.usage}\n${view.summary}`;
  const commandsBlock = [
    "Commands:",
    ...view.entries.map((entry) => formatRow(entry.label, entry.summary, labelWidth)),
  ].join("\n");

  return [
    heading,
    commandsBlock,
    `Run \`lore ${view.shellPath} <command> --help\` for options and examples.`,
  ].join("\n\n");
}

function renderCommandHelp(
  definition: CommandDefinition,
  definitions: readonly CommandDefinition[],
): string {
  const view = commandHelpView(definition, definitions);
  const blocks: string[] = [`Usage: ${view.usage}\n${view.summary}`];

  const allOptions = [...view.commandOptions, ...view.contextOptions];
  const labelWidth = Math.min(
    36,
    Math.max(
      14,
      ...view.arguments.map((argument) => argument.syntax.length),
      ...allOptions.map((option) => option.syntax.length),
    ),
  );

  if (view.arguments.length > 0) {
    const lines = [
      "Arguments:",
      ...view.arguments.map((argument) =>
        formatRow(
          argument.syntax,
          argument.detail ?? (argument.required ? "Required." : "Optional."),
          labelWidth,
        ),
      ),
    ];
    blocks.push(lines.join("\n"));
  }

  if (allOptions.length > 0) {
    const lines = [
      "Options:",
      ...allOptions.map((option) => formatRow(option.syntax, option.detail, labelWidth)),
    ];
    blocks.push(lines.join("\n"));
  }

  if (view.notes.length > 0) {
    blocks.push(["Notes:", ...view.notes.map((note) => `  ${note}`)].join("\n"));
  }

  if (view.examples.length > 0) {
    const header = view.examples.length === 1 ? "Example:" : "Examples:";
    blocks.push([header, ...view.examples.map((example) => `  ${example}`)].join("\n"));
  }

  blocks.push(
    [
      "Global: --json, --debug, --log-level <level> (default: error), -h/--help",
      `Contract: ${view.contractCommand}`,
    ].join("\n"),
  );

  return blocks.join("\n\n");
}

function maxLabelWidth(entries: readonly HelpMenuEntry[]): number {
  return Math.max(14, ...entries.map((entry) => entry.label.length));
}

function formatRow(label: string, description: string, width: number): string {
  const gap = label.length < width ? " ".repeat(width - label.length + 2) : "  ";
  return `  ${label}${gap}${description}`;
}
