import {
  MAX_NESTING_DEPTH,
  NO_WRAPPER,
  advanceWrapper,
  isLoreExecutable,
  isShellAssignment,
  startPosixWrapper,
  type DetectableShellSyntax,
  type WrapperMode,
} from "./command-match.js";
import {
  consumePosixHeredocs,
  readPosixHeredocDelimiter,
  type HeredocSpec,
  type PosixScanCursor,
} from "./posix-heredoc.js";
import {
  matchPosixRedirection,
  readPosixWord,
  scanBacktickSubstitution,
  type PosixWordCallbacks,
} from "./posix-word.js";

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

const WORD_CALLBACKS: PosixWordCallbacks = {
  scanParenSubst: scanParenSubstitution,
  scanInlineScript: (script, depth) =>
    scanBlock({ input: script, pos: 0, depth, isFish: false }, "eof", true),
};

export function scanPosixLike(command: string, isFish: boolean): boolean {
  return scanBlock({ input: command, pos: 0, depth: 0, isFish }, "eof", true);
}

function scanParenSubstitution(cursor: PosixScanCursor): boolean {
  cursor.depth += 1;
  const matched = scanBlock(cursor, "paren", true);
  cursor.depth -= 1;
  return matched;
}

function scanBlock(
  cursor: PosixScanCursor,
  stopAt: "eof" | "paren",
  initialExpectCommand: boolean,
): boolean {
  if (cursor.depth > MAX_NESTING_DEPTH) return false;

  const { input, isFish } = cursor;
  const syntax: DetectableShellSyntax = isFish ? "fish" : "posix";
  let expectCommand = initialExpectCommand;
  let expectRedirectTarget = false;
  let wrapper: WrapperMode = NO_WRAPPER;
  let caseDepth = 0;
  let pendingCaseWord = false;
  const heredocQueue: HeredocSpec[] = [];

  const resetCommand = (): void => {
    expectCommand = true;
    expectRedirectTarget = false;
    wrapper = NO_WRAPPER;
  };

  while (cursor.pos < input.length) {
    const ch = input[cursor.pos]!;

    if (ch === " " || ch === "\t" || ch === "\r") {
      cursor.pos += 1;
      continue;
    }

    if (ch === "\\" && input[cursor.pos + 1] === "\n") {
      cursor.pos += 2;
      continue;
    }
    if (ch === "\\" && input[cursor.pos + 1] === "\r" && input[cursor.pos + 2] === "\n") {
      cursor.pos += 3;
      continue;
    }

    if (ch === "\n") {
      cursor.pos += 1;
      if (
        heredocQueue.length > 0 &&
        consumePosixHeredocs(cursor, heredocQueue, scanParenSubstitution, (subCursor, inDq) =>
          scanBacktickSubstitution(subCursor, inDq, WORD_CALLBACKS.scanInlineScript),
        )
      ) {
        return true;
      }
      resetCommand();
      continue;
    }

    if (ch === "#") {
      while (cursor.pos < input.length && input[cursor.pos] !== "\n") cursor.pos += 1;
      continue;
    }

    if (ch === ")") {
      if (caseDepth > 0 && !pendingCaseWord && !expectCommand) {
        cursor.pos += 1;
        expectCommand = true;
        wrapper = NO_WRAPPER;
        continue;
      }
      cursor.pos += 1;
      if (stopAt === "paren") return false;
      expectRedirectTarget = false;
      continue;
    }

    if (ch === "(") {
      if (caseDepth > 0 && !pendingCaseWord && !expectCommand) {
        skipCasePatternParens(cursor);
        expectCommand = true;
        wrapper = NO_WRAPPER;
        continue;
      }
      cursor.pos += 1;
      cursor.depth += 1;
      const matched = scanBlock(cursor, "paren", expectCommand || isFish);
      cursor.depth -= 1;
      if (matched) return true;
      if (expectCommand) {
        expectCommand = false;
        wrapper = NO_WRAPPER;
      }
      expectRedirectTarget = false;
      continue;
    }

    if (ch === ";" || ch === "|") {
      const next = input[cursor.pos + 1];
      cursor.pos += next === ch || next === "&" ? 2 : 1;
      resetCommand();
      continue;
    }

    if (ch === "&") {
      const next = input[cursor.pos + 1];
      if (next === ">") {
        cursor.pos += input[cursor.pos + 2] === ">" ? 3 : 2;
        expectRedirectTarget = true;
        continue;
      }
      cursor.pos += next === "&" ? 2 : 1;
      resetCommand();
      continue;
    }

    if ((ch === "<" || ch === ">") && input[cursor.pos + 1] === "(") {
      cursor.pos += 2;
      if (scanParenSubstitution(cursor)) return true;
      expectRedirectTarget = false;
      continue;
    }

    const redirectLen = matchPosixRedirection(input, cursor.pos);
    if (redirectLen > 0) {
      const op = input.slice(cursor.pos, cursor.pos + redirectLen);
      cursor.pos += redirectLen;
      if (!isFish && (op.endsWith("<<") || op.endsWith("<<-")) && !op.endsWith("<<<")) {
        const spec = readPosixHeredocDelimiter(cursor, op.endsWith("<<-"));
        if (spec !== undefined) heredocQueue.push(spec);
      } else {
        expectRedirectTarget = true;
      }
      continue;
    }

    const word = readPosixWord(cursor, WORD_CALLBACKS);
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
      wrapper = NO_WRAPPER;
      continue;
    }

    // Standalone `{` starts a command group or function body (e.g. `fn() { lore ...; }`).
    if (!word.hasQuotes && word.text === "{") {
      expectCommand = true;
      wrapper = NO_WRAPPER;
      continue;
    }

    if (!expectCommand) continue;

    if (wrapper.kind !== "none") {
      const step = advanceWrapper(wrapper, word);
      wrapper = step.next;
      if (step.action === "consumed") continue;
      if (step.action === "args") {
        expectCommand = false;
        continue;
      }
    }

    if (isShellAssignment(word)) continue;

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

    if (isLoreExecutable(word.text, syntax)) return true;

    const nextWrapper = startPosixWrapper(word.text);
    if (nextWrapper.kind !== "none") {
      wrapper = nextWrapper;
      continue;
    }

    expectCommand = false;
  }

  return false;
}

function skipCasePatternParens(cursor: PosixScanCursor): void {
  const { input } = cursor;
  cursor.pos += 1;
  while (cursor.pos < input.length && input[cursor.pos] !== ")") {
    cursor.pos += input[cursor.pos] === "\\" && cursor.pos + 1 < input.length ? 2 : 1;
  }
  if (cursor.pos < input.length) cursor.pos += 1;
}
