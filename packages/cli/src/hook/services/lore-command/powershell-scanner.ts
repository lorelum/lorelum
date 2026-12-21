import {
  MAX_NESTING_DEPTH,
  NO_WRAPPER,
  advanceWrapper,
  isLoreExecutable,
  startRtkWrapper,
  type WrapperMode,
} from "./command-match.js";
import {
  consumePowerShellHereString,
  findPowerShellHereStringStart,
  readPowerShellWord,
  type PowerShellCursor,
} from "./powershell-tokens.js";

export function scanPowerShell(command: string): boolean {
  return scanBlock({ input: command, pos: 0, depth: 0 }, "eof");
}

function scanSubexpression(cursor: PowerShellCursor): boolean {
  cursor.depth += 1;
  const matched = scanBlock(cursor, "paren");
  cursor.depth -= 1;
  return matched;
}

function scanBlock(cursor: PowerShellCursor, stopAt: "eof" | "paren"): boolean {
  if (cursor.depth > MAX_NESTING_DEPTH) return false;

  const { input } = cursor;
  let expectCommand = true;
  let afterCallOperator = false;
  let wrapper: WrapperMode = NO_WRAPPER;

  const resetCommand = (): void => {
    expectCommand = true;
    afterCallOperator = false;
    wrapper = NO_WRAPPER;
  };

  while (cursor.pos < input.length) {
    const ch = input[cursor.pos]!;

    if (ch === " " || ch === "\t" || ch === "\r") {
      cursor.pos += 1;
      continue;
    }

    if (ch === "`" && input[cursor.pos + 1] === "\n") {
      cursor.pos += 2;
      continue;
    }
    if (ch === "`" && input[cursor.pos + 1] === "\r" && input[cursor.pos + 2] === "\n") {
      cursor.pos += 3;
      continue;
    }

    if (ch === "#") {
      while (cursor.pos < input.length && input[cursor.pos] !== "\n") cursor.pos += 1;
      continue;
    }

    if (ch === "<" && input[cursor.pos + 1] === "#") {
      const end = input.indexOf("#>", cursor.pos + 2);
      cursor.pos = end === -1 ? input.length : end + 2;
      continue;
    }

    if (ch === "@" && (input[cursor.pos + 1] === "'" || input[cursor.pos + 1] === '"')) {
      const quote = input[cursor.pos + 1]!;
      const bodyStart = findPowerShellHereStringStart(input, cursor.pos + 2);
      if (bodyStart !== -1) {
        if (consumePowerShellHereString(cursor, bodyStart, quote, scanSubexpression)) return true;
        expectCommand = false;
        continue;
      }
    }

    if (ch === "\n" || ch === ";" || ch === "{") {
      cursor.pos += 1;
      resetCommand();
      continue;
    }

    if (ch === "|") {
      cursor.pos += input[cursor.pos + 1] === "|" ? 2 : 1;
      resetCommand();
      continue;
    }

    if (ch === ">") {
      const next = input[cursor.pos + 1];
      cursor.pos += next === "&" || next === ">" ? 2 : 1;
      continue;
    }

    if (ch === "&") {
      if (input[cursor.pos + 1] === "&") {
        cursor.pos += 2;
        resetCommand();
        continue;
      }
      // Call operator `& <cmd>` keeps command position and allows quoted executable paths.
      cursor.pos += 1;
      expectCommand = true;
      afterCallOperator = true;
      wrapper = NO_WRAPPER;
      continue;
    }

    if (ch === "(") {
      cursor.pos += 1;
      if (scanSubexpression(cursor)) return true;
      expectCommand = false;
      afterCallOperator = false;
      continue;
    }

    if (ch === ")" || ch === "}") {
      cursor.pos += 1;
      if (ch === ")" && stopAt === "paren") return false;
      expectCommand = false;
      afterCallOperator = false;
      continue;
    }

    // Dot-source operator `. <cmd>` (only when followed by horizontal whitespace)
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
    const word = readPowerShellWord(cursor, scanSubexpression);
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
      if (consumeEquals(cursor)) {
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

    // Bare quoted strings (e.g. `$cmd = "lore"`) are string literals in PowerShell, not calls.
    if (!word.hasQuotes || canInvokeQuoted) {
      if (isLoreExecutable(word.text, "powershell")) return true;
      const nextWrapper = startRtkWrapper(word.text);
      if (nextWrapper.kind !== "none") {
        wrapper = nextWrapper;
        continue;
      }
    }

    expectCommand = false;
  }

  return false;
}

function consumeEquals(cursor: PowerShellCursor): boolean {
  const { input } = cursor;
  let i = cursor.pos;
  while (i < input.length && (input[i] === " " || input[i] === "\t")) i += 1;
  if (input[i] === "=" && input[i + 1] !== "=") {
    cursor.pos = i + 1;
    return true;
  }
  return false;
}
