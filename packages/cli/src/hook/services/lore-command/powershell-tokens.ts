import { MAX_NESTING_DEPTH, type WordToken } from "./command-match.js";

export interface PowerShellCursor {
  readonly input: string;
  pos: number;
  depth: number;
}

export interface PowerShellWordResult extends WordToken {
  matched: boolean;
}

const WORD_BREAK_CHARS = new Set([" ", "\t", "\r", "\n", ";", "|", "&", ">", "(", ")", "{", "}"]);

export function findPowerShellHereStringStart(input: string, pos: number): number {
  let i = pos;
  while (i < input.length && (input[i] === " " || input[i] === "\t")) i += 1;
  if (input[i] === "\r" && input[i + 1] === "\n") return i + 2;
  if (input[i] === "\n") return i + 1;
  return -1;
}

export function consumePowerShellHereString(
  cursor: PowerShellCursor,
  bodyStart: number,
  quote: string,
  scanSubexpression: (cursor: PowerShellCursor) => boolean,
): boolean {
  const { input } = cursor;
  const closing = `${quote}@`;
  cursor.pos = bodyStart;
  let bodyEnd = input.length;

  while (cursor.pos < input.length) {
    const lineStart = cursor.pos;
    const nl = input.indexOf("\n", lineStart);
    const lineEnd = nl === -1 ? input.length : nl;
    const nextPos = nl === -1 ? input.length : nl + 1;

    let line = input.slice(lineStart, lineEnd);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line === closing) {
      // Leave cursor at the trailing newline so the main loop transitions to command position.
      cursor.pos = lineEnd;
      bodyEnd = lineStart;
      break;
    }
    cursor.pos = nextPos;
  }

  if (quote === '"' && bodyEnd > bodyStart) {
    return scanHereStringSubexpressions(
      input.slice(bodyStart, bodyEnd),
      cursor.depth + 1,
      scanSubexpression,
    );
  }
  return false;
}

export function readPowerShellWord(
  cursor: PowerShellCursor,
  scanSubexpression: (cursor: PowerShellCursor) => boolean,
): PowerShellWordResult {
  const { input } = cursor;
  let text = "";
  let hasQuotes = false;

  while (cursor.pos < input.length) {
    const ch = input[cursor.pos]!;
    if (WORD_BREAK_CHARS.has(ch)) break;

    if (ch === "$" && input[cursor.pos + 1] === "(") {
      cursor.pos += 2;
      if (scanSubexpression(cursor)) return { matched: true, text, hasQuotes };
      continue;
    }

    if (ch === "'") {
      hasQuotes = true;
      text += readSingleQuoted(cursor);
      continue;
    }

    if (ch === '"') {
      hasQuotes = true;
      const dq = readDoubleQuoted(cursor, scanSubexpression);
      if (dq.matched) return { matched: true, text, hasQuotes };
      text += dq.text;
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

  return { matched: false, text, hasQuotes };
}

function scanHereStringSubexpressions(
  body: string,
  depth: number,
  scanSubexpression: (cursor: PowerShellCursor) => boolean,
): boolean {
  if (depth > MAX_NESTING_DEPTH || !/lore/i.test(body)) return false;
  const subCursor: PowerShellCursor = { input: body, pos: 0, depth };
  while (subCursor.pos < body.length) {
    const ch = body[subCursor.pos]!;
    if (ch === "`" && subCursor.pos + 1 < body.length) {
      subCursor.pos += 2;
      continue;
    }
    if (ch === "$" && body[subCursor.pos + 1] === "(") {
      subCursor.pos += 2;
      if (scanSubexpression(subCursor)) return true;
      continue;
    }
    subCursor.pos += 1;
  }
  return false;
}

function readSingleQuoted(cursor: PowerShellCursor): string {
  const { input } = cursor;
  cursor.pos += 1;
  let out = "";
  while (cursor.pos < input.length) {
    if (input[cursor.pos] === "'") {
      if (input[cursor.pos + 1] === "'") {
        out += "'";
        cursor.pos += 2;
        continue;
      }
      cursor.pos += 1;
      break;
    }
    out += input[cursor.pos]!;
    cursor.pos += 1;
  }
  return out;
}

function readDoubleQuoted(
  cursor: PowerShellCursor,
  scanSubexpression: (cursor: PowerShellCursor) => boolean,
): { matched: boolean; text: string } {
  const { input } = cursor;
  cursor.pos += 1;
  let text = "";

  while (cursor.pos < input.length) {
    const ch = input[cursor.pos]!;
    if (ch === "`" && cursor.pos + 1 < input.length) {
      text += input[cursor.pos + 1]!;
      cursor.pos += 2;
      continue;
    }
    if (ch === '"') {
      if (input[cursor.pos + 1] === '"') {
        text += '"';
        cursor.pos += 2;
        continue;
      }
      cursor.pos += 1;
      break;
    }
    if (ch === "$" && input[cursor.pos + 1] === "(") {
      cursor.pos += 2;
      if (scanSubexpression(cursor)) return { matched: true, text };
      continue;
    }
    text += ch;
    cursor.pos += 1;
  }

  return { matched: false, text };
}
