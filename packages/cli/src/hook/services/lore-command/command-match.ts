import type { ShellSyntax } from "../../types.js";

export type DetectableShellSyntax = Exclude<ShellSyntax, "unknown">;

export const MAX_NESTING_DEPTH = 32;

export interface WordToken {
  text: string;
  hasQuotes: boolean;
  hasQuoteBeforeEquals?: boolean;
}

export type WrapperMode =
  | { kind: "none" }
  | {
      kind: "options";
      optionsDone: boolean;
      skipNextValue: boolean;
      valueFlags?: ReadonlySet<string>;
      allowAssignments?: boolean;
      /** For `timeout`: skip one positional duration argument before the wrapped command. */
      expectPositional?: boolean;
      /** For `command`: flags matching this pattern (e.g. `-v`/`-V`) switch to non-exec args. */
      nonExecFlags?: RegExp;
    }
  | { kind: "rtk"; optionsDone: boolean; seenProxy: boolean };

export const NO_WRAPPER: WrapperMode = { kind: "none" };

const POSIX_ENV_VALUE_FLAGS = new Set(["-u", "-C", "-P", "-S"]);
const POSIX_EXEC_VALUE_FLAGS = new Set(["-a"]);
const POSIX_NICE_VALUE_FLAGS = new Set(["-n"]);
const POSIX_STDBUF_VALUE_FLAGS = new Set(["-i", "-o", "-e"]);
const POSIX_TIMEOUT_VALUE_FLAGS = new Set(["-k", "-s"]);

export function basenameOf(word: string): string {
  const slashIndex = Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\"));
  return slashIndex >= 0 ? word.slice(slashIndex + 1) : word;
}

export function isLoreExecutable(word: string, syntax: DetectableShellSyntax): boolean {
  if (word.length === 0) return false;
  const base = basenameOf(word);
  if (base.length === 0) return false;
  switch (syntax) {
    case "posix":
    case "fish":
      return base === "lore" || /^lore\.(?:exe|cmd)$/i.test(base);
    case "powershell":
      return /^lore(?:\.(?:exe|cmd|bat|ps1))?$/i.test(base);
    case "cmd":
      return /^lore(?:\.(?:exe|cmd|bat))?$/i.test(base);
  }
}

export function isShellAssignment(word: WordToken): boolean {
  return !word.hasQuoteBeforeEquals && /^[A-Za-z_][A-Za-z0-9_]*=/.test(word.text);
}

export function startPosixWrapper(commandWord: string): WrapperMode {
  switch (basenameOf(commandWord)) {
    case "env":
      return {
        kind: "options",
        optionsDone: false,
        skipNextValue: false,
        valueFlags: POSIX_ENV_VALUE_FLAGS,
        allowAssignments: true,
      };
    case "command":
      return {
        kind: "options",
        optionsDone: false,
        skipNextValue: false,
        nonExecFlags: /[vV]/,
      };
    case "exec":
      return {
        kind: "options",
        optionsDone: false,
        skipNextValue: false,
        valueFlags: POSIX_EXEC_VALUE_FLAGS,
      };
    case "nohup":
    case "builtin":
    case "time":
      return { kind: "options", optionsDone: false, skipNextValue: false };
    case "nice":
      return {
        kind: "options",
        optionsDone: false,
        skipNextValue: false,
        valueFlags: POSIX_NICE_VALUE_FLAGS,
      };
    case "stdbuf":
      return {
        kind: "options",
        optionsDone: false,
        skipNextValue: false,
        valueFlags: POSIX_STDBUF_VALUE_FLAGS,
      };
    case "timeout":
      return {
        kind: "options",
        optionsDone: false,
        skipNextValue: false,
        valueFlags: POSIX_TIMEOUT_VALUE_FLAGS,
        expectPositional: true,
      };
    case "rtk":
      return { kind: "rtk", optionsDone: false, seenProxy: false };
    default:
      return NO_WRAPPER;
  }
}

export function startRtkWrapper(commandWord: string): WrapperMode {
  const base = basenameOf(commandWord).toLowerCase();
  if (base === "rtk" || base === "rtk.exe") {
    return { kind: "rtk", optionsDone: false, seenProxy: false };
  }
  return NO_WRAPPER;
}

/**
 * Advances wrapper state for one word in command position:
 * - `"consumed"`: word is a wrapper flag/argument; remain in command position.
 * - `"args"`: wrapper turns this call into non-execution (e.g. `command -v lore`).
 * - `"command"`: wrapper ended; evaluate this word as the wrapped command.
 */
export function advanceWrapper(
  wrapper: WrapperMode,
  word: WordToken,
): { action: "consumed" | "args" | "command"; next: WrapperMode } {
  const { text, hasQuotes } = word;

  if (wrapper.kind === "none") {
    return { action: "command", next: wrapper };
  }

  if (wrapper.kind === "rtk") {
    if (!wrapper.optionsDone && !hasQuotes) {
      if (text === "--") {
        return { action: "consumed", next: { ...wrapper, optionsDone: true } };
      }
      if (text.startsWith("-") && text.length > 1) {
        return { action: "consumed", next: wrapper };
      }
    }
    if (!wrapper.seenProxy && !hasQuotes && text === "proxy") {
      return { action: "consumed", next: { kind: "rtk", optionsDone: false, seenProxy: true } };
    }
    return { action: "command", next: NO_WRAPPER };
  }

  if (wrapper.skipNextValue) {
    return { action: "consumed", next: { ...wrapper, skipNextValue: false } };
  }

  if (!wrapper.optionsDone && !hasQuotes) {
    if (text === "--") {
      return { action: "consumed", next: { ...wrapper, optionsDone: true } };
    }
    if (wrapper.valueFlags?.has(text)) {
      return { action: "consumed", next: { ...wrapper, skipNextValue: true } };
    }
    if (text.startsWith("-") && text.length > 1) {
      if (wrapper.nonExecFlags?.test(text.slice(1))) {
        return { action: "args", next: NO_WRAPPER };
      }
      return { action: "consumed", next: wrapper };
    }
  }

  if (wrapper.allowAssignments && /^[^=]+=/.test(text)) {
    return { action: "consumed", next: wrapper };
  }

  if (wrapper.expectPositional) {
    return { action: "consumed", next: NO_WRAPPER };
  }

  return { action: "command", next: NO_WRAPPER };
}
