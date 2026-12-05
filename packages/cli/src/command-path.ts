export interface PositionalSyntaxLike {
  readonly name: string;
  readonly required: boolean;
  readonly variadic?: true;
}

/** Splits a dotted capability ID into its non-empty shell command segments. */
export function commandSegments(id: string): readonly string[] {
  const segments = id.split(".");
  if (segments.some((segment) => segment.length === 0)) {
    throw new Error(`Invalid command path: "${id}".`);
  }
  return segments;
}

/** Formats a dotted capability ID or group prefix as a space-separated shell path. */
export function commandShellPath(id: string): string {
  return id === "lore" ? "lore" : commandSegments(id).join(" ");
}

/** Formats an actionable shell Help command for root, group, or leaf targets. */
export function commandHelpInvocation(target: string): string {
  return target === "unknown" || target === "lore"
    ? "lore --help"
    : `lore ${commandShellPath(target)} --help`;
}

/** Formats one positional argument placeholder such as `<text>` or `[pack...]`. */
export function positionalSyntax(positional: PositionalSyntaxLike): string {
  const name = positional.name + (positional.variadic ? "..." : "");
  return positional.required ? `<${name}>` : `[${name}]`;
}

/** Formats a command's canonical usage string without the leading `lore` or `[options]`. */
export function commandUsageLine(id: string, positionals: readonly PositionalSyntaxLike[]): string {
  return [commandShellPath(id), ...positionals.map(positionalSyntax)].join(" ");
}
