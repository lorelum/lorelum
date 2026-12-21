import {
  NO_WRAPPER,
  advanceWrapper,
  isLoreExecutable,
  startRtkWrapper,
  type WrapperMode,
} from "./command-match.js";

const WORD_BREAK_CHARS = new Set([" ", "\t", "\r", "\n", "&", "|", "<", ">", "(", ")"]);

/** Single-line CMD lexical scanner (multi-line CMD is already declined upstream). */
export function scanCmd(command: string): boolean {
  let pos = 0;
  let expectCommand = true;
  let expectRedirectTarget = false;
  let wrapper: WrapperMode = NO_WRAPPER;

  const resetCommand = (): void => {
    expectCommand = true;
    expectRedirectTarget = false;
    wrapper = NO_WRAPPER;
  };

  while (pos < command.length) {
    const ch = command[pos]!;

    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      if (ch === "\n") resetCommand();
      pos += 1;
      continue;
    }

    if (ch === "&" || ch === "|") {
      pos += command[pos + 1] === ch ? 2 : 1;
      resetCommand();
      continue;
    }

    if (ch === "(") {
      pos += 1;
      resetCommand();
      continue;
    }

    if (ch === ")") {
      pos += 1;
      expectCommand = false;
      expectRedirectTarget = false;
      continue;
    }

    const redirectLen = matchRedirection(command, pos);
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

    const token = readToken(command, pos);
    pos = token.nextPos;

    if (expectRedirectTarget) {
      expectRedirectTarget = false;
      continue;
    }

    if (!expectCommand) continue;

    // `REM` and `::` comment out the rest of the line in CMD
    if (!token.hasQuotes && (token.text.toUpperCase() === "REM" || token.text.startsWith("::"))) {
      const eol = command.indexOf("\n", pos);
      pos = eol === -1 ? command.length : eol;
      expectCommand = false;
      continue;
    }

    if (wrapper.kind !== "none") {
      const step = advanceWrapper(wrapper, token);
      wrapper = step.next;
      if (step.action === "consumed") continue;
      if (step.action === "args") {
        expectCommand = false;
        continue;
      }
    }

    if (!token.hasQuotes && token.text.toUpperCase() === "CALL") continue;

    if (isLoreExecutable(token.text, "cmd")) return true;

    const nextWrapper = startRtkWrapper(token.text);
    if (nextWrapper.kind !== "none") {
      wrapper = nextWrapper;
      continue;
    }

    expectCommand = false;
  }

  return false;
}

function readToken(
  command: string,
  startPos: number,
): { text: string; hasQuotes: boolean; nextPos: number } {
  let pos = startPos;
  let text = "";
  let hasQuotes = false;

  while (pos < command.length) {
    const ch = command[pos]!;
    if (WORD_BREAK_CHARS.has(ch)) break;
    if (ch === '"') {
      hasQuotes = true;
      pos += 1;
      while (pos < command.length && command[pos] !== '"') {
        text += command[pos]!;
        pos += 1;
      }
      if (pos < command.length) pos += 1;
      continue;
    }
    if (ch === "^" && pos + 1 < command.length) {
      text += command[pos + 1]!;
      pos += 2;
      continue;
    }
    text += ch;
    pos += 1;
  }

  return { text, hasQuotes, nextPos: pos };
}

function matchRedirection(command: string, pos: number): number {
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
