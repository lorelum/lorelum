import type { ShellSyntax } from "../types.js";

export type DetectableShellSyntax = Exclude<ShellSyntax, "unknown">;

const MAX_NESTING_DEPTH = 32;

const POSIX_CONTROL_KEYWORDS = new Set([
  "if",
  "then",
  "elif",
  "else",
  "do",
  "while",
  "until",
  "!",
  "coproc",
  "{",
]);

const FISH_CONTROL_KEYWORDS = new Set(["and", "or", "not", "begin"]);

const POSIX_ENV_VALUE_FLAGS = new Set(["-u", "-C", "-P", "-S"]);
const POSIX_TIMEOUT_VALUE_FLAGS = new Set(["-k", "-s"]);
const POSIX_STDBUF_VALUE_FLAGS = new Set(["-i", "-o", "-e"]);

type WrapperMode =
  | { kind: "none" }
  | { kind: "env"; optionsDone: boolean; skipNextValue: boolean }
  | { kind: "command"; optionsDone: boolean }
  | { kind: "exec"; optionsDone: boolean; skipNextValue: boolean }
  | {
      kind: "simple";
      optionsDone: boolean;
      valueFlags?: ReadonlySet<string>;
      skipNextValue: boolean;
    }
  | { kind: "timeout"; optionsDone: boolean; expectDuration: boolean; skipNextValue: boolean }
  | { kind: "rtk"; optionsDone: boolean; seenProxy: boolean };

interface HeredocSpec {
  delimiter: string;
  quoted: boolean;
  stripTabs: boolean;
}

interface PosixCursor {
  readonly input: string;
  pos: number;
  depth: number;
  readonly isFish: boolean;
}

interface WordScanResult {
  matched: boolean;
  text: string;
  hasQuoteBeforeEquals: boolean;
  hasQuotes: boolean;
}

/**
 * Lightweight lexical check for whether an outer shell command invokes `lore`
 * in a command position (including command substitutions and common wrappers).
 *
 * Intentionally avoids spawning shells, reading referenced script files, or
 * parsing full shell ASTs; indirect script invocations belong to `all-shell`.
 */
export function invokesLoreCommand(command: string, syntax: DetectableShellSyntax): boolean {
  if (!/lore/i.test(command)) return false;
  switch (syntax) {
    case "posix":
      return scanPosixBlock({ input: command, pos: 0, depth: 0, isFish: false }, "eof", true);
    case "fish":
      return scanPosixBlock({ input: command, pos: 0, depth: 0, isFish: true }, "eof", true);
    case "powershell":
      return scanPowerShellBlock({ input: command, pos: 0, depth: 0 }, "eof");
    case "cmd":
      return scanCmd(command);
  }
}

function isLoreExecutable(word: string, syntax: DetectableShellSyntax): boolean {
  if (word.length === 0) return false;
  const slashIndex = Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\"));
  const base = slashIndex >= 0 ? word.slice(slashIndex + 1) : word;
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

function basenameOf(word: string): string {
  const slashIndex = Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\"));
  return slashIndex >= 0 ? word.slice(slashIndex + 1) : word;
}

function isPosixAssignment(word: WordScanResult): boolean {
  if (word.hasQuoteBeforeEquals) return false;
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(word.text);
}

function startWrapperMode(commandName: string): WrapperMode {
  switch (commandName) {
    case "env":
      return { kind: "env", optionsDone: false, skipNextValue: false };
    case "command":
      return { kind: "command", optionsDone: false };
    case "exec":
      return { kind: "exec", optionsDone: false, skipNextValue: false };
    case "nohup":
    case "builtin":
    case "time":
      return { kind: "simple", optionsDone: false, skipNextValue: false };
    case "nice":
      return {
        kind: "simple",
        optionsDone: false,
        valueFlags: new Set(["-n"]),
        skipNextValue: false,
      };
    case "stdbuf":
      return {
        kind: "simple",
        optionsDone: false,
        valueFlags: POSIX_STDBUF_VALUE_FLAGS,
        skipNextValue: false,
      };
    case "timeout":
      return { kind: "timeout", optionsDone: false, expectDuration: true, skipNextValue: false };
    case "rtk":
      return { kind: "rtk", optionsDone: false, seenProxy: false };
    default:
      return { kind: "none" };
  }
}

/**
 * Advances wrapper state for a word in command position.
 * Returns:
 * - `"consumed"`: word belongs to wrapper options/arguments; stay in command position.
 * - `"args"`: wrapper turns this invocation into non-execution (e.g. `command -v lore`).
 * - `"command"`: wrapper ended; evaluate this word as the wrapped command.
 */
function advanceWrapper(
  wrapper: WrapperMode,
  word: WordScanResult,
): { action: "consumed" | "args" | "command"; next: WrapperMode } {
  const text = word.text;
  switch (wrapper.kind) {
    case "none":
      return { action: "command", next: wrapper };
    case "env": {
      if (wrapper.skipNextValue) {
        return { action: "consumed", next: { ...wrapper, skipNextValue: false } };
      }
      if (!wrapper.optionsDone && !word.hasQuotes) {
        if (text === "--") {
          return { action: "consumed", next: { ...wrapper, optionsDone: true } };
        }
        if (POSIX_ENV_VALUE_FLAGS.has(text)) {
          return { action: "consumed", next: { ...wrapper, skipNextValue: true } };
        }
        if (text.startsWith("-") && text.length > 1) {
          return { action: "consumed", next: wrapper };
        }
      }
      if (/^[^=]+=/.test(text)) {
        return { action: "consumed", next: wrapper };
      }
      return { action: "command", next: { kind: "none" } };
    }
    case "command": {
      if (!wrapper.optionsDone && !word.hasQuotes) {
        if (text === "--") {
          return { action: "consumed", next: { kind: "command", optionsDone: true } };
        }
        if (text.startsWith("-") && text.length > 1) {
          if (/[vV]/.test(text.slice(1))) {
            return { action: "args", next: { kind: "none" } };
          }
          return { action: "consumed", next: wrapper };
        }
      }
      return { action: "command", next: { kind: "none" } };
    }
    case "exec": {
      if (wrapper.skipNextValue) {
        return { action: "consumed", next: { ...wrapper, skipNextValue: false } };
      }
      if (!wrapper.optionsDone && !word.hasQuotes) {
        if (text === "--") {
          return { action: "consumed", next: { ...wrapper, optionsDone: true } };
        }
        if (text === "-a") {
          return { action: "consumed", next: { ...wrapper, skipNextValue: true } };
        }
        if (text.startsWith("-") && text.length > 1) {
          return { action: "consumed", next: wrapper };
        }
      }
      return { action: "command", next: { kind: "none" } };
    }
    case "simple": {
      if (wrapper.skipNextValue) {
        return { action: "consumed", next: { ...wrapper, skipNextValue: false } };
      }
      if (!wrapper.optionsDone && !word.hasQuotes) {
        if (text === "--") {
          return { action: "consumed", next: { ...wrapper, optionsDone: true } };
        }
        if (wrapper.valueFlags?.has(text)) {
          return { action: "consumed", next: { ...wrapper, skipNextValue: true } };
        }
        if (text.startsWith("-") && text.length > 1) {
          return { action: "consumed", next: wrapper };
        }
      }
      return { action: "command", next: { kind: "none" } };
    }
    case "timeout": {
      if (wrapper.skipNextValue) {
        return { action: "consumed", next: { ...wrapper, skipNextValue: false } };
      }
      if (!wrapper.optionsDone && !word.hasQuotes) {
        if (text === "--") {
          return { action: "consumed", next: { ...wrapper, optionsDone: true } };
        }
        if (POSIX_TIMEOUT_VALUE_FLAGS.has(text)) {
          return { action: "consumed", next: { ...wrapper, skipNextValue: true } };
        }
        if (text.startsWith("-") && text.length > 1) {
          return { action: "consumed", next: wrapper };
        }
      }
      if (wrapper.expectDuration) {
        return { action: "consumed", next: { kind: "none" } };
      }
      return { action: "command", next: { kind: "none" } };
    }
    case "rtk": {
      if (!wrapper.optionsDone && !word.hasQuotes) {
        if (text === "--") {
          return { action: "consumed", next: { ...wrapper, optionsDone: true } };
        }
        if (text.startsWith("-") && text.length > 1) {
          return { action: "consumed", next: wrapper };
        }
      }
      if (!wrapper.seenProxy && !word.hasQuotes && text === "proxy") {
        return { action: "consumed", next: { kind: "rtk", optionsDone: false, seenProxy: true } };
      }
      return { action: "command", next: { kind: "none" } };
    }
  }
}

// ---------------------------------------------------------------------------
// POSIX / fish scanner
// ---------------------------------------------------------------------------

function scanPosixBlock(
  cursor: PosixCursor,
  stopAt: "eof" | "paren",
  initialExpectCommand: boolean,
): boolean {
  if (cursor.depth > MAX_NESTING_DEPTH) return false;

  const { input, isFish } = cursor;
  const syntax: DetectableShellSyntax = isFish ? "fish" : "posix";
  let expectCommand = initialExpectCommand;
  let expectRedirectTarget = false;
  let wrapper: WrapperMode = { kind: "none" };
  let caseDepth = 0;
  let pendingCaseWord = false;
  const heredocQueue: HeredocSpec[] = [];

  while (cursor.pos < input.length) {
    const ch = input[cursor.pos]!;

    // Horizontal whitespace
    if (ch === " " || ch === "\t" || ch === "\r") {
      cursor.pos += 1;
      continue;
    }

    // Line continuation `\` + newline
    if (ch === "\\" && input[cursor.pos + 1] === "\n") {
      cursor.pos += 2;
      continue;
    }
    if (ch === "\\" && input[cursor.pos + 1] === "\r" && input[cursor.pos + 2] === "\n") {
      cursor.pos += 3;
      continue;
    }

    // Newline ends the current command and consumes any queued POSIX heredocs.
    if (ch === "\n") {
      cursor.pos += 1;
      if (heredocQueue.length > 0) {
        if (consumePosixHeredocs(cursor, heredocQueue)) return true;
      }
      expectCommand = true;
      expectRedirectTarget = false;
      wrapper = { kind: "none" };
      continue;
    }

    // Line comment at token boundary
    if (ch === "#") {
      while (cursor.pos < input.length && input[cursor.pos] !== "\n") {
        cursor.pos += 1;
      }
      continue;
    }

    // Closing paren for `$(...)`, `<(...)`, `>(...)`, subshell `(...)`, or `case` pattern
    if (ch === ")") {
      if (caseDepth > 0 && !pendingCaseWord && !expectCommand) {
        cursor.pos += 1;
        expectCommand = true;
        wrapper = { kind: "none" };
        continue;
      }
      if (stopAt === "paren") {
        cursor.pos += 1;
        return false;
      }
      cursor.pos += 1;
      expectRedirectTarget = false;
      continue;
    }

    // Opening paren: subshell in command position, command substitution in fish, or grouped args
    if (ch === "(") {
      if (caseDepth > 0 && !pendingCaseWord && !expectCommand) {
        // Optional `(` starting a POSIX case pattern like `(a|b) lore ...`
        cursor.pos += 1;
        while (cursor.pos < input.length && input[cursor.pos] !== ")") {
          if (input[cursor.pos] === "\\" && cursor.pos + 1 < input.length) {
            cursor.pos += 2;
            continue;
          }
          cursor.pos += 1;
        }
        if (cursor.pos < input.length) cursor.pos += 1;
        expectCommand = true;
        wrapper = { kind: "none" };
        continue;
      }
      cursor.pos += 1;
      cursor.depth += 1;
      const matched = scanPosixBlock(cursor, "paren", expectCommand || isFish);
      cursor.depth -= 1;
      if (matched) return true;
      if (expectCommand) {
        expectCommand = false;
        wrapper = { kind: "none" };
      }
      expectRedirectTarget = false;
      continue;
    }

    // Command separators: `;`, `;;`, `&&`, `||`, `|`, `|&`, `&`
    if (ch === ";") {
      cursor.pos += 1;
      if (input[cursor.pos] === ";" || input[cursor.pos] === "&") {
        cursor.pos += 1;
      }
      expectCommand = true;
      expectRedirectTarget = false;
      wrapper = { kind: "none" };
      continue;
    }
    if (ch === "|") {
      cursor.pos += 1;
      if (input[cursor.pos] === "|" || input[cursor.pos] === "&") {
        cursor.pos += 1;
      }
      expectCommand = true;
      expectRedirectTarget = false;
      wrapper = { kind: "none" };
      continue;
    }

    if (ch === "&") {
      const next = input[cursor.pos + 1];
      if (next === ">") {
        // `&>` / `&>>` redirect stdout+stderr; preserves command position
        cursor.pos += input[cursor.pos + 2] === ">" ? 3 : 2;
        expectRedirectTarget = true;
        continue;
      }
      cursor.pos += next === "&" ? 2 : 1;
      expectCommand = true;
      expectRedirectTarget = false;
      wrapper = { kind: "none" };
      continue;
    }

    // Process substitution `<(...)` / `>(...)`
    if ((ch === "<" || ch === ">") && input[cursor.pos + 1] === "(") {
      cursor.pos += 2;
      cursor.depth += 1;
      const matched = scanPosixBlock(cursor, "paren", true);
      cursor.depth -= 1;
      if (matched) return true;
      expectRedirectTarget = false;
      continue;
    }

    // Redirections (with optional numeric fd prefix like `2>` / `1>&2`)
    const redirectLen = matchPosixRedirection(input, cursor.pos);
    if (redirectLen > 0) {
      const op = input.slice(cursor.pos, cursor.pos + redirectLen);
      cursor.pos += redirectLen;
      if (!isFish && (op.endsWith("<<") || op.endsWith("<<-")) && !op.endsWith("<<<")) {
        const spec = readPosixHeredocDelimiter(cursor, op.endsWith("<<-"));
        if (spec !== undefined) heredocQueue.push(spec);
      } else if (!op.endsWith(">&") && !op.endsWith("<&")) {
        expectRedirectTarget = true;
      } else {
        // e.g. `2>&1` or `2>& 1`: if target is attached without space, next readPosixWord consumes it
        expectRedirectTarget = true;
      }
      continue;
    }

    // Regular word (may contain quotes, escapes, `$(...)`, backticks)
    const word = readPosixWord(cursor);
    if (word.matched) return true;

    if (expectRedirectTarget) {
      expectRedirectTarget = false;
      continue;
    }

    if (pendingCaseWord) {
      pendingCaseWord = false;
      continue;
    }

    if (!word.hasQuotes && word.text === "esac" && caseDepth > 0) {
      caseDepth -= 1;
      expectCommand = false;
      wrapper = { kind: "none" };
      continue;
    }

    // Standalone `{` starts a command group or function body (e.g. `fn() { lore ...; }`).
    if (!word.hasQuotes && word.text === "{") {
      expectCommand = true;
      wrapper = { kind: "none" };
      continue;
    }

    if (!expectCommand) continue;

    // Evaluate wrapper progression first
    if (wrapper.kind !== "none") {
      const step = advanceWrapper(wrapper, word);
      wrapper = step.next;
      if (step.action === "consumed") continue;
      if (step.action === "args") {
        expectCommand = false;
        continue;
      }
    }

    // Environment assignment prefix before command (e.g. `FOO=1 lore ...`, supported in POSIX and fish 3.1+)
    if (isPosixAssignment(word)) {
      continue;
    }

    // Shell control keywords that introduce another command
    if (
      !word.hasQuotes &&
      (POSIX_CONTROL_KEYWORDS.has(word.text) || (isFish && FISH_CONTROL_KEYWORDS.has(word.text)))
    ) {
      continue;
    }

    if (!word.hasQuotes && word.text === "case") {
      caseDepth += 1;
      pendingCaseWord = true;
      expectCommand = false;
      continue;
    }

    if (isLoreExecutable(word.text, syntax)) {
      return true;
    }

    // Check transparent wrapper commands (only when unquoted/basename matches)
    const nextWrapper = startWrapperMode(basenameOf(word.text));
    if (nextWrapper.kind !== "none") {
      wrapper = nextWrapper;
      continue;
    }

    expectCommand = false;
  }

  return false;
}

function matchPosixRedirection(input: string, pos: number): number {
  let i = pos;
  while (i < input.length && input[i]! >= "0" && input[i]! <= "9") {
    i += 1;
  }
  const ch = input[i];
  if (ch !== "<" && ch !== ">") return 0;

  if (ch === "<") {
    if (input[i + 1] === "<") {
      if (input[i + 2] === "<" || input[i + 2] === "-") return i + 3 - pos;
      return i + 2 - pos;
    }
    if (input[i + 1] === ">" || input[i + 1] === "&") return i + 2 - pos;
    return i + 1 - pos;
  }

  // `>`
  if (input[i + 1] === ">" || input[i + 1] === "&" || input[i + 1] === "|") {
    return i + 2 - pos;
  }
  return i + 1 - pos;
}

function readPosixHeredocDelimiter(
  cursor: PosixCursor,
  stripTabs: boolean,
): HeredocSpec | undefined {
  const { input } = cursor;
  while (cursor.pos < input.length && (input[cursor.pos] === " " || input[cursor.pos] === "\t")) {
    cursor.pos += 1;
  }
  let delimiter = "";
  let quoted = false;

  while (cursor.pos < input.length) {
    const ch = input[cursor.pos]!;
    if (
      ch === " " ||
      ch === "\t" ||
      ch === "\r" ||
      ch === "\n" ||
      ch === ";" ||
      ch === "&" ||
      ch === "|" ||
      ch === "(" ||
      ch === ")" ||
      ch === "<" ||
      ch === ">"
    ) {
      break;
    }
    if (ch === "'") {
      quoted = true;
      cursor.pos += 1;
      while (cursor.pos < input.length && input[cursor.pos] !== "'") {
        delimiter += input[cursor.pos]!;
        cursor.pos += 1;
      }
      if (cursor.pos < input.length) cursor.pos += 1;
      continue;
    }
    if (ch === '"') {
      quoted = true;
      cursor.pos += 1;
      while (cursor.pos < input.length && input[cursor.pos] !== '"') {
        if (input[cursor.pos] === "\\" && cursor.pos + 1 < input.length) {
          cursor.pos += 1;
        }
        delimiter += input[cursor.pos]!;
        cursor.pos += 1;
      }
      if (cursor.pos < input.length) cursor.pos += 1;
      continue;
    }
    if (ch === "\\" && cursor.pos + 1 < input.length) {
      quoted = true;
      cursor.pos += 1;
      delimiter += input[cursor.pos]!;
      cursor.pos += 1;
      continue;
    }
    delimiter += ch;
    cursor.pos += 1;
  }

  return delimiter.length > 0 ? { delimiter, quoted, stripTabs } : undefined;
}

function consumePosixHeredocs(cursor: PosixCursor, queue: HeredocSpec[]): boolean {
  const { input } = cursor;
  while (queue.length > 0 && cursor.pos < input.length) {
    const spec = queue.shift()!;
    const bodyStart = cursor.pos;
    let bodyEnd = input.length;

    while (cursor.pos < input.length) {
      const lineStart = cursor.pos;
      let lineEnd = input.indexOf("\n", lineStart);
      let nextPos: number;
      if (lineEnd === -1) {
        lineEnd = input.length;
        nextPos = input.length;
      } else {
        nextPos = lineEnd + 1;
      }

      let line = input.slice(lineStart, lineEnd);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      const comparable = spec.stripTabs ? line.replace(/^\t+/, "") : line;

      cursor.pos = nextPos;
      if (comparable === spec.delimiter) {
        bodyEnd = lineStart;
        break;
      }
    }

    if (!spec.quoted && bodyEnd > bodyStart) {
      const body = input.slice(bodyStart, bodyEnd);
      if (scanUnquotedSubstitutions(body, cursor.depth + 1)) {
        return true;
      }
    }
  }
  return false;
}

/** Scans only `$(...)` and backtick substitutions inside unquoted heredoc bodies. */
function scanUnquotedSubstitutions(body: string, depth: number): boolean {
  if (depth > MAX_NESTING_DEPTH || !/lore/i.test(body)) return false;
  const cursor: PosixCursor = { input: body, pos: 0, depth, isFish: false };

  while (cursor.pos < body.length) {
    const ch = body[cursor.pos]!;
    if (ch === "\\" && cursor.pos + 1 < body.length) {
      cursor.pos += 2;
      continue;
    }
    if (ch === "$" && body[cursor.pos + 1] === "(") {
      cursor.pos += 2;
      cursor.depth += 1;
      const matched = scanPosixBlock(cursor, "paren", true);
      cursor.depth -= 1;
      if (matched) return true;
      continue;
    }
    if (ch === "`") {
      if (scanBacktickSubstitution(cursor, false)) return true;
      continue;
    }
    cursor.pos += 1;
  }

  return false;
}

function readPosixWord(cursor: PosixCursor): WordScanResult {
  const { input, isFish } = cursor;
  let text = "";
  let hasQuotes = false;
  let hasQuoteBeforeEquals = false;
  let seenEquals = false;

  while (cursor.pos < input.length) {
    const ch = input[cursor.pos]!;

    if (
      ch === " " ||
      ch === "\t" ||
      ch === "\r" ||
      ch === "\n" ||
      ch === ";" ||
      ch === "&" ||
      ch === "|" ||
      ch === "<" ||
      ch === ">" ||
      ch === "(" ||
      ch === ")"
    ) {
      break;
    }

    // ANSI-C quoting `$'...'`
    if (!isFish && ch === "$" && input[cursor.pos + 1] === "'") {
      hasQuotes = true;
      if (!seenEquals) hasQuoteBeforeEquals = true;
      cursor.pos += 2;
      while (cursor.pos < input.length && input[cursor.pos] !== "'") {
        if (input[cursor.pos] === "\\" && cursor.pos + 1 < input.length) {
          cursor.pos += 1;
        }
        text += input[cursor.pos]!;
        cursor.pos += 1;
      }
      if (cursor.pos < input.length) cursor.pos += 1;
      continue;
    }

    // Command substitution `$(...)` (skip arithmetic `$((...))` start as plain parens inside)
    if (ch === "$" && input[cursor.pos + 1] === "(") {
      cursor.pos += 2;
      cursor.depth += 1;
      const matched = scanPosixBlock(cursor, "paren", true);
      cursor.depth -= 1;
      if (matched) {
        return { matched: true, text, hasQuoteBeforeEquals, hasQuotes };
      }
      continue;
    }

    // Backtick substitution `` `...` `` (POSIX only)
    if (!isFish && ch === "`") {
      if (scanBacktickSubstitution(cursor, false)) {
        return { matched: true, text, hasQuoteBeforeEquals, hasQuotes };
      }
      continue;
    }

    // Single quotes
    if (ch === "'") {
      hasQuotes = true;
      if (!seenEquals) hasQuoteBeforeEquals = true;
      cursor.pos += 1;
      while (cursor.pos < input.length && input[cursor.pos] !== "'") {
        if (isFish && input[cursor.pos] === "\\" && cursor.pos + 1 < input.length) {
          cursor.pos += 1;
        }
        text += input[cursor.pos]!;
        cursor.pos += 1;
      }
      if (cursor.pos < input.length) cursor.pos += 1;
      continue;
    }

    // Double quotes (skip literal text, still scan embedded `$(...)` and POSIX backticks)
    if (ch === '"') {
      hasQuotes = true;
      if (!seenEquals) hasQuoteBeforeEquals = true;
      cursor.pos += 1;
      while (cursor.pos < input.length && input[cursor.pos] !== '"') {
        const inner = input[cursor.pos]!;
        if (inner === "\\" && cursor.pos + 1 < input.length) {
          const escaped = input[cursor.pos + 1]!;
          if (escaped === "\n") {
            cursor.pos += 2;
            continue;
          }
          cursor.pos += 2;
          text += escaped;
          continue;
        }
        if (inner === "$" && input[cursor.pos + 1] === "(") {
          cursor.pos += 2;
          cursor.depth += 1;
          const matched = scanPosixBlock(cursor, "paren", true);
          cursor.depth -= 1;
          if (matched) {
            return { matched: true, text, hasQuoteBeforeEquals, hasQuotes };
          }
          continue;
        }
        if (!isFish && inner === "`") {
          if (scanBacktickSubstitution(cursor, true)) {
            return { matched: true, text, hasQuoteBeforeEquals, hasQuotes };
          }
          continue;
        }
        text += inner;
        cursor.pos += 1;
      }
      if (cursor.pos < input.length) cursor.pos += 1;
      continue;
    }

    // Backslash escape outside quotes
    if (ch === "\\" && cursor.pos + 1 < input.length) {
      if (input[cursor.pos + 1] === "\n") {
        cursor.pos += 2;
        continue;
      }
      hasQuotes = true;
      if (!seenEquals) hasQuoteBeforeEquals = true;
      cursor.pos += 1;
      text += input[cursor.pos]!;
      cursor.pos += 1;
      continue;
    }

    if (ch === "=") seenEquals = true;
    text += ch;
    cursor.pos += 1;
  }

  return { matched: false, text, hasQuoteBeforeEquals, hasQuotes };
}

function scanBacktickSubstitution(cursor: PosixCursor, insideDoubleQuote: boolean): boolean {
  const { input } = cursor;
  cursor.pos += 1; // opening backtick
  let inner = "";

  while (cursor.pos < input.length && input[cursor.pos] !== "`") {
    const ch = input[cursor.pos]!;
    if (ch === "\\" && cursor.pos + 1 < input.length) {
      const next = input[cursor.pos + 1]!;
      if (next === "`" || next === "$" || next === "\\" || (insideDoubleQuote && next === '"')) {
        inner += next;
        cursor.pos += 2;
        continue;
      }
    }
    inner += ch;
    cursor.pos += 1;
  }
  if (cursor.pos < input.length) cursor.pos += 1; // closing backtick

  if (cursor.depth >= MAX_NESTING_DEPTH || !/lore/i.test(inner)) return false;
  return scanPosixBlock(
    { input: inner, pos: 0, depth: cursor.depth + 1, isFish: false },
    "eof",
    true,
  );
}

// ---------------------------------------------------------------------------
// PowerShell scanner
// ---------------------------------------------------------------------------

interface PowerShellCursor {
  readonly input: string;
  pos: number;
  depth: number;
}

function scanPowerShellBlock(cursor: PowerShellCursor, stopAt: "eof" | "paren"): boolean {
  if (cursor.depth > MAX_NESTING_DEPTH) return false;

  const { input } = cursor;
  let expectCommand = true;
  let afterCallOperator = false;
  let wrapper: WrapperMode = { kind: "none" };

  while (cursor.pos < input.length) {
    const ch = input[cursor.pos]!;

    if (ch === " " || ch === "\t" || ch === "\r") {
      cursor.pos += 1;
      continue;
    }

    // Backtick line continuation
    if (ch === "`" && input[cursor.pos + 1] === "\n") {
      cursor.pos += 2;
      continue;
    }
    if (ch === "`" && input[cursor.pos + 1] === "\r" && input[cursor.pos + 2] === "\n") {
      cursor.pos += 3;
      continue;
    }

    // Line comment `# ...`
    if (ch === "#") {
      while (cursor.pos < input.length && input[cursor.pos] !== "\n") {
        cursor.pos += 1;
      }
      continue;
    }

    // Block comment `<# ... #>`
    if (ch === "<" && input[cursor.pos + 1] === "#") {
      const end = input.indexOf("#>", cursor.pos + 2);
      cursor.pos = end === -1 ? input.length : end + 2;
      continue;
    }

    // Here-strings `@'...'@` and `@"..."@`
    if (ch === "@" && (input[cursor.pos + 1] === "'" || input[cursor.pos + 1] === '"')) {
      const quote = input[cursor.pos + 1]!;
      const lineBreak = findPowerShellHereStringStart(input, cursor.pos + 2);
      if (lineBreak !== -1) {
        if (consumePowerShellHereString(cursor, lineBreak, quote)) return true;
        expectCommand = false;
        continue;
      }
    }

    if (ch === "\n" || ch === ";" || ch === "{") {
      cursor.pos += 1;
      expectCommand = true;
      afterCallOperator = false;
      wrapper = { kind: "none" };
      continue;
    }

    if (ch === "|") {
      cursor.pos += input[cursor.pos + 1] === "|" ? 2 : 1;
      expectCommand = true;
      afterCallOperator = false;
      wrapper = { kind: "none" };
      continue;
    }

    // Stream redirection like `2>&1`, `*>&1`, or `> out.txt`
    if (ch === ">") {
      cursor.pos += input[cursor.pos + 1] === "&" || input[cursor.pos + 1] === ">" ? 2 : 1;
      continue;
    }

    if (ch === "&") {
      if (input[cursor.pos + 1] === "&") {
        cursor.pos += 2;
        expectCommand = true;
        afterCallOperator = false;
        wrapper = { kind: "none" };
        continue;
      }
      // Call operator `& <cmd>` keeps command position and allows quoted executable paths.
      cursor.pos += 1;
      expectCommand = true;
      afterCallOperator = true;
      wrapper = { kind: "none" };
      continue;
    }

    if (ch === "(") {
      cursor.pos += 1;
      cursor.depth += 1;
      const matched = scanPowerShellBlock(cursor, "paren");
      cursor.depth -= 1;
      if (matched) return true;
      expectCommand = false;
      afterCallOperator = false;
      continue;
    }

    if (ch === ")") {
      cursor.pos += 1;
      if (stopAt === "paren") return false;
      expectCommand = false;
      afterCallOperator = false;
      continue;
    }

    if (ch === "}") {
      cursor.pos += 1;
      expectCommand = false;
      afterCallOperator = false;
      continue;
    }

    // Dot-source operator `. <cmd>` (only when followed by whitespace)
    if (
      expectCommand &&
      ch === "." &&
      (input[cursor.pos + 1] === " " || input[cursor.pos + 1] === "\t")
    ) {
      cursor.pos += 1;
      afterCallOperator = true;
      continue;
    }

    const wordStart = cursor.pos;
    const word = readPowerShellWord(cursor);
    if (word.matched) return true;
    if (!expectCommand) continue;

    // Assignment `$var = <cmd>` or `$var=<cmd>` puts the right-hand side in command position.
    if (!word.hasQuotes && !afterCallOperator && word.text.startsWith("$")) {
      const compactEq = /^\$[A-Za-z0-9_]+=(?!=)/.exec(input.slice(wordStart, cursor.pos));
      if (compactEq !== null) {
        cursor.pos = wordStart + compactEq[0].length;
        afterCallOperator = false;
        continue;
      }
      if (consumePowerShellEquals(cursor)) {
        afterCallOperator = false;
        continue;
      }
    }

    let fromWrapper = false;
    if (wrapper.kind !== "none") {
      const step = advanceWrapper(wrapper, word);
      wrapper = step.next;
      if (step.action === "consumed") continue;
      if (step.action === "args") {
        expectCommand = false;
        afterCallOperator = false;
        continue;
      }
      fromWrapper = true;
    }

    const canInvokeQuoted = afterCallOperator || fromWrapper;
    afterCallOperator = false;

    // In PowerShell, bare quoted strings (e.g. `$cmd = "lore"`) are string literals, not invocations.
    if ((!word.hasQuotes || canInvokeQuoted) && isLoreExecutable(word.text, "powershell")) {
      return true;
    }

    if (!word.hasQuotes || canInvokeQuoted) {
      const base = basenameOf(word.text).toLowerCase();
      if (base === "rtk" || base === "rtk.exe") {
        wrapper = { kind: "rtk", optionsDone: false, seenProxy: false };
        continue;
      }
    }

    expectCommand = false;
  }

  return false;
}

function consumePowerShellEquals(cursor: PowerShellCursor): boolean {
  const { input } = cursor;
  let i = cursor.pos;
  while (i < input.length && (input[i] === " " || input[i] === "\t")) i += 1;
  if (input[i] === "=" && input[i + 1] !== "=") {
    cursor.pos = i + 1;
    return true;
  }
  return false;
}

function findPowerShellHereStringStart(input: string, pos: number): number {
  let i = pos;
  while (i < input.length && (input[i] === " " || input[i] === "\t")) i += 1;
  if (input[i] === "\r" && input[i + 1] === "\n") return i + 2;
  if (input[i] === "\n") return i + 1;
  return -1;
}

function consumePowerShellHereString(
  cursor: PowerShellCursor,
  bodyStart: number,
  quote: string,
): boolean {
  const { input } = cursor;
  const closing = `${quote}@`;
  cursor.pos = bodyStart;
  let bodyEnd = input.length;

  while (cursor.pos < input.length) {
    const lineStart = cursor.pos;
    let lineEnd = input.indexOf("\n", lineStart);
    let nextPos: number;
    if (lineEnd === -1) {
      lineEnd = input.length;
      nextPos = input.length;
    } else {
      nextPos = lineEnd + 1;
    }

    let line = input.slice(lineStart, lineEnd);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line === closing) {
      // Stop at the trailing newline so the main loop transitions back to command position.
      cursor.pos = lineEnd;
      bodyEnd = lineStart;
      break;
    }
    cursor.pos = nextPos;
  }

  if (quote === '"' && bodyEnd > bodyStart) {
    const body = input.slice(bodyStart, bodyEnd);
    return scanPowerShellSubexpressions(body, cursor.depth + 1);
  }
  return false;
}

function scanPowerShellSubexpressions(body: string, depth: number): boolean {
  if (depth > MAX_NESTING_DEPTH || !/lore/i.test(body)) return false;
  const cursor: PowerShellCursor = { input: body, pos: 0, depth };
  while (cursor.pos < body.length) {
    const ch = body[cursor.pos]!;
    if (ch === "`" && cursor.pos + 1 < body.length) {
      cursor.pos += 2;
      continue;
    }
    if (ch === "$" && body[cursor.pos + 1] === "(") {
      cursor.pos += 2;
      cursor.depth += 1;
      const matched = scanPowerShellBlock(cursor, "paren");
      cursor.depth -= 1;
      if (matched) return true;
      continue;
    }
    cursor.pos += 1;
  }
  return false;
}

function readPowerShellWord(cursor: PowerShellCursor): WordScanResult {
  const { input } = cursor;
  let text = "";
  let hasQuotes = false;

  while (cursor.pos < input.length) {
    const ch = input[cursor.pos]!;
    if (
      ch === " " ||
      ch === "\t" ||
      ch === "\r" ||
      ch === "\n" ||
      ch === ";" ||
      ch === "|" ||
      ch === "&" ||
      ch === ">" ||
      ch === "(" ||
      ch === ")" ||
      ch === "{" ||
      ch === "}"
    ) {
      break;
    }

    if (ch === "$" && input[cursor.pos + 1] === "(") {
      cursor.pos += 2;
      cursor.depth += 1;
      const matched = scanPowerShellBlock(cursor, "paren");
      cursor.depth -= 1;
      if (matched) return { matched: true, text, hasQuoteBeforeEquals: false, hasQuotes };
      continue;
    }

    if (ch === "'") {
      hasQuotes = true;
      cursor.pos += 1;
      while (cursor.pos < input.length) {
        if (input[cursor.pos] === "'") {
          if (input[cursor.pos + 1] === "'") {
            text += "'";
            cursor.pos += 2;
            continue;
          }
          cursor.pos += 1;
          break;
        }
        text += input[cursor.pos]!;
        cursor.pos += 1;
      }
      continue;
    }

    if (ch === '"') {
      hasQuotes = true;
      cursor.pos += 1;
      while (cursor.pos < input.length) {
        const inner = input[cursor.pos]!;
        if (inner === "`" && cursor.pos + 1 < input.length) {
          text += input[cursor.pos + 1]!;
          cursor.pos += 2;
          continue;
        }
        if (inner === '"') {
          if (input[cursor.pos + 1] === '"') {
            text += '"';
            cursor.pos += 2;
            continue;
          }
          cursor.pos += 1;
          break;
        }
        if (inner === "$" && input[cursor.pos + 1] === "(") {
          cursor.pos += 2;
          cursor.depth += 1;
          const matched = scanPowerShellBlock(cursor, "paren");
          cursor.depth -= 1;
          if (matched) return { matched: true, text, hasQuoteBeforeEquals: false, hasQuotes };
          continue;
        }
        text += inner;
        cursor.pos += 1;
      }
      continue;
    }

    if (ch === "`" && cursor.pos + 1 < input.length) {
      hasQuotes = true;
      text += input[cursor.pos + 1]!;
      cursor.pos += 2;
      continue;
    }

    text += ch;
    cursor.pos += 1;
  }

  return { matched: false, text, hasQuoteBeforeEquals: false, hasQuotes };
}

// ---------------------------------------------------------------------------
// CMD scanner (single-line; multi-line CMD is already declined upstream)
// ---------------------------------------------------------------------------

function scanCmd(command: string): boolean {
  let pos = 0;
  let expectCommand = true;
  let expectRedirectTarget = false;
  let wrapper: WrapperMode = { kind: "none" };

  while (pos < command.length) {
    const ch = command[pos]!;

    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      if (ch === "\n") {
        expectCommand = true;
        expectRedirectTarget = false;
        wrapper = { kind: "none" };
      }
      pos += 1;
      continue;
    }

    if (ch === "&" || ch === "|") {
      pos += command[pos + 1] === ch ? 2 : 1;
      expectCommand = true;
      expectRedirectTarget = false;
      wrapper = { kind: "none" };
      continue;
    }

    if (ch === "(") {
      pos += 1;
      expectCommand = true;
      expectRedirectTarget = false;
      wrapper = { kind: "none" };
      continue;
    }

    if (ch === ")") {
      pos += 1;
      expectCommand = false;
      expectRedirectTarget = false;
      continue;
    }

    // CMD redirections: `<`, `>`, `>>`, `>&`, `<&` with optional single-digit handle (`0`..`9`)
    const redirectLen = matchCmdRedirection(command, pos);
    if (redirectLen > 0) {
      pos += redirectLen;
      expectRedirectTarget = true;
      continue;
    }

    // Echo suppression prefix `@` in command position
    if (expectCommand && !expectRedirectTarget && ch === "@") {
      pos += 1;
      continue;
    }

    // Read one CMD token (double quotes and `^` escape)
    let text = "";
    let hasQuotes = false;
    while (pos < command.length) {
      const c = command[pos]!;
      if (
        c === " " ||
        c === "\t" ||
        c === "\r" ||
        c === "\n" ||
        c === "&" ||
        c === "|" ||
        c === "<" ||
        c === ">" ||
        c === "(" ||
        c === ")"
      ) {
        break;
      }
      if (c === '"') {
        hasQuotes = true;
        pos += 1;
        while (pos < command.length && command[pos] !== '"') {
          text += command[pos]!;
          pos += 1;
        }
        if (pos < command.length) pos += 1;
        continue;
      }
      if (c === "^" && pos + 1 < command.length) {
        text += command[pos + 1]!;
        pos += 2;
        continue;
      }
      text += c;
      pos += 1;
    }

    if (expectRedirectTarget) {
      expectRedirectTarget = false;
      continue;
    }

    if (!expectCommand) continue;

    // `REM` and `::` comment out the rest of the line in CMD
    if (!hasQuotes && (text.toUpperCase() === "REM" || text.startsWith("::"))) {
      const eol = command.indexOf("\n", pos);
      pos = eol === -1 ? command.length : eol;
      expectCommand = false;
      continue;
    }

    if (wrapper.kind !== "none") {
      const step = advanceWrapper(wrapper, {
        matched: false,
        text,
        hasQuoteBeforeEquals: false,
        hasQuotes,
      });
      wrapper = step.next;
      if (step.action === "consumed") continue;
      if (step.action === "args") {
        expectCommand = false;
        continue;
      }
    }

    if (!hasQuotes && text.toUpperCase() === "CALL") {
      continue;
    }

    if (isLoreExecutable(text, "cmd")) return true;

    const base = basenameOf(text).toLowerCase();
    if (base === "rtk" || base === "rtk.exe") {
      wrapper = { kind: "rtk", optionsDone: false, seenProxy: false };
      continue;
    }

    expectCommand = false;
  }

  return false;
}

function matchCmdRedirection(command: string, pos: number): number {
  let i = pos;
  const ch = command[i]!;
  if (ch >= "0" && ch <= "9" && (command[i + 1] === "<" || command[i + 1] === ">")) {
    i += 1;
  }
  const op = command[i];
  if (op === "<") {
    return command[i + 1] === "&" ? i + 2 - pos : i + 1 - pos;
  }
  if (op === ">") {
    return command[i + 1] === ">" || command[i + 1] === "&" ? i + 2 - pos : i + 1 - pos;
  }
  return 0;
}
