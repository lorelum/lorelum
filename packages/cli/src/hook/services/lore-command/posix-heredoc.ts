import { MAX_NESTING_DEPTH } from "./command-match.js";

export interface HeredocSpec {
  delimiter: string;
  quoted: boolean;
  stripTabs: boolean;
}

export interface PosixScanCursor {
  readonly input: string;
  pos: number;
  depth: number;
  readonly isFish: boolean;
}

const DELIMITER_BREAK_CHARS = new Set([" ", "\t", "\r", "\n", ";", "&", "|", "(", ")", "<", ">"]);

export function readPosixHeredocDelimiter(
  cursor: PosixScanCursor,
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
    if (DELIMITER_BREAK_CHARS.has(ch)) break;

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

/**
 * Consumes queued POSIX heredoc bodies after a newline.
 * Quoted heredocs are skipped verbatim; unquoted heredocs still scan `$(...)` and backticks.
 */
export function consumePosixHeredocs(
  cursor: PosixScanCursor,
  queue: HeredocSpec[],
  scanParenSubst: (cursor: PosixScanCursor) => boolean,
  scanBacktickSubst: (cursor: PosixScanCursor, insideDoubleQuote: boolean) => boolean,
): boolean {
  const { input } = cursor;

  while (queue.length > 0 && cursor.pos < input.length) {
    const spec = queue.shift()!;
    const bodyStart = cursor.pos;
    let bodyEnd = input.length;

    while (cursor.pos < input.length) {
      const lineStart = cursor.pos;
      const nl = input.indexOf("\n", lineStart);
      const lineEnd = nl === -1 ? input.length : nl;
      const nextPos = nl === -1 ? input.length : nl + 1;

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
      if (
        scanUnquotedBodySubstitutions(body, cursor.depth + 1, scanParenSubst, scanBacktickSubst)
      ) {
        return true;
      }
    }
  }

  return false;
}

function scanUnquotedBodySubstitutions(
  body: string,
  depth: number,
  scanParenSubst: (cursor: PosixScanCursor) => boolean,
  scanBacktickSubst: (cursor: PosixScanCursor, insideDoubleQuote: boolean) => boolean,
): boolean {
  if (depth > MAX_NESTING_DEPTH || !/lore/i.test(body)) return false;
  const subCursor: PosixScanCursor = { input: body, pos: 0, depth, isFish: false };

  while (subCursor.pos < body.length) {
    const ch = body[subCursor.pos]!;
    if (ch === "\\" && subCursor.pos + 1 < body.length) {
      subCursor.pos += 2;
      continue;
    }
    if (ch === "$" && body[subCursor.pos + 1] === "(") {
      subCursor.pos += 2;
      if (scanParenSubst(subCursor)) return true;
      continue;
    }
    if (ch === "`") {
      if (scanBacktickSubst(subCursor, false)) return true;
      continue;
    }
    subCursor.pos += 1;
  }

  return false;
}
