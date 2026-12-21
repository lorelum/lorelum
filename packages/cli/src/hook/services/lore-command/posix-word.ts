import { MAX_NESTING_DEPTH, type WordToken } from "./command-match.js";
import type { PosixScanCursor } from "./posix-heredoc.js";

const WORD_BREAK_CHARS = new Set([" ", "\t", "\r", "\n", ";", "&", "|", "<", ">", "(", ")"]);

export interface PosixWordResult extends WordToken {
  matched: boolean;
}

export interface PosixWordCallbacks {
  scanParenSubst: (cursor: PosixScanCursor) => boolean;
  scanInlineScript: (script: string, depth: number) => boolean;
}

export function matchPosixRedirection(input: string, pos: number): number {
  let i = pos;
  while (i < input.length && input[i]! >= "0" && input[i]! <= "9") i += 1;
  const ch = input[i];
  if (ch !== "<" && ch !== ">") return 0;

  const next = input[i + 1];
  if (ch === "<") {
    if (next === "<") {
      return input[i + 2] === "<" || input[i + 2] === "-" ? i + 3 - pos : i + 2 - pos;
    }
    return next === ">" || next === "&" ? i + 2 - pos : i + 1 - pos;
  }
  return next === ">" || next === "&" || next === "|" ? i + 2 - pos : i + 1 - pos;
}

export function readPosixWord(
  cursor: PosixScanCursor,
  callbacks: PosixWordCallbacks,
): PosixWordResult {
  const { input, isFish } = cursor;
  let text = "";
  let hasQuotes = false;
  let hasQuoteBeforeEquals = false;
  let seenEquals = false;

  const markQuoted = (): void => {
    hasQuotes = true;
    if (!seenEquals) hasQuoteBeforeEquals = true;
  };

  while (cursor.pos < input.length) {
    const ch = input[cursor.pos]!;
    if (WORD_BREAK_CHARS.has(ch)) break;

    if (!isFish && ch === "$" && input[cursor.pos + 1] === "'") {
      markQuoted();
      text += readQuotedLiteral(cursor, 2, "'", true);
      continue;
    }

    if (ch === "$" && input[cursor.pos + 1] === "(") {
      cursor.pos += 2;
      if (callbacks.scanParenSubst(cursor)) {
        return { matched: true, text, hasQuotes, hasQuoteBeforeEquals };
      }
      continue;
    }

    if (!isFish && ch === "`") {
      if (scanBacktickSubstitution(cursor, false, callbacks.scanInlineScript)) {
        return { matched: true, text, hasQuotes, hasQuoteBeforeEquals };
      }
      continue;
    }

    if (ch === "'") {
      markQuoted();
      text += readQuotedLiteral(cursor, 1, "'", isFish);
      continue;
    }

    if (ch === '"') {
      markQuoted();
      const dq = readDoubleQuoted(cursor, callbacks);
      if (dq.matched) return { matched: true, text, hasQuotes, hasQuoteBeforeEquals };
      text += dq.text;
      continue;
    }

    if (ch === "\\" && cursor.pos + 1 < input.length) {
      if (input[cursor.pos + 1] === "\n") {
        cursor.pos += 2;
        continue;
      }
      markQuoted();
      text += input[cursor.pos + 1]!;
      cursor.pos += 2;
      continue;
    }

    if (ch === "=") seenEquals = true;
    text += ch;
    cursor.pos += 1;
  }

  return { matched: false, text, hasQuotes, hasQuoteBeforeEquals };
}

export function scanBacktickSubstitution(
  cursor: PosixScanCursor,
  insideDoubleQuote: boolean,
  scanInlineScript: (script: string, depth: number) => boolean,
): boolean {
  const { input } = cursor;
  cursor.pos += 1;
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
  if (cursor.pos < input.length) cursor.pos += 1;

  if (cursor.depth >= MAX_NESTING_DEPTH || !/lore/i.test(inner)) return false;
  return scanInlineScript(inner, cursor.depth + 1);
}

function readQuotedLiteral(
  cursor: PosixScanCursor,
  prefixLen: number,
  closing: string,
  allowBackslash: boolean,
): string {
  const { input } = cursor;
  cursor.pos += prefixLen;
  let out = "";
  while (cursor.pos < input.length && input[cursor.pos] !== closing) {
    if (allowBackslash && input[cursor.pos] === "\\" && cursor.pos + 1 < input.length) {
      cursor.pos += 1;
    }
    out += input[cursor.pos]!;
    cursor.pos += 1;
  }
  if (cursor.pos < input.length) cursor.pos += 1;
  return out;
}

function readDoubleQuoted(
  cursor: PosixScanCursor,
  callbacks: PosixWordCallbacks,
): { matched: boolean; text: string } {
  const { input, isFish } = cursor;
  cursor.pos += 1;
  let text = "";

  while (cursor.pos < input.length && input[cursor.pos] !== '"') {
    const ch = input[cursor.pos]!;
    if (ch === "\\" && cursor.pos + 1 < input.length) {
      const escaped = input[cursor.pos + 1]!;
      cursor.pos += 2;
      if (escaped !== "\n") text += escaped;
      continue;
    }
    if (ch === "$" && input[cursor.pos + 1] === "(") {
      cursor.pos += 2;
      if (callbacks.scanParenSubst(cursor)) return { matched: true, text };
      continue;
    }
    if (!isFish && ch === "`") {
      if (scanBacktickSubstitution(cursor, true, callbacks.scanInlineScript)) {
        return { matched: true, text };
      }
      continue;
    }
    text += ch;
    cursor.pos += 1;
  }

  if (cursor.pos < input.length) cursor.pos += 1;
  return { matched: false, text };
}
