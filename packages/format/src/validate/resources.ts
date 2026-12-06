import { PACK_RESOURCE_ROOTS, type PackResourceRoot } from "../primitives";
import type { ValidationIssue } from "./report";

export { PACK_RESOURCE_ROOTS, type PackResourceRoot };

/** A resource link found in a Practice Markdown body. */
export interface ResourceLink {
  /** The Pack-root-relative path after the `resource:` scheme. */
  readonly path: string;
  /** The complete target as written in the Markdown link. */
  readonly target: string;
  /** One-based source line containing the link. */
  readonly line: number;
  /** One-based source column at the opening `[` of the link. */
  readonly column: number;
}

export interface ResourcePathResult {
  readonly valid: true;
  readonly path: string;
  readonly root: PackResourceRoot;
}

export interface InvalidResourcePathResult {
  readonly valid: false;
  readonly reason: string;
}

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

/**
 * Validate the path portion of a `resource:` target without touching the
 * filesystem. The returned path is intentionally not normalized: traversal
 * and platform-specific spellings must be rejected rather than rewritten.
 */
export function validateResourcePath(path: string): ResourcePathResult | InvalidResourcePathResult {
  if (path.length === 0) return { valid: false, reason: "path is empty" };
  if (path.startsWith("/") || path.startsWith("\\")) {
    return { valid: false, reason: "path must be Pack-root-relative" };
  }
  if (hasControlCharacter(path)) {
    return { valid: false, reason: "path contains a control character" };
  }
  if (path.includes("\\")) return { valid: false, reason: "backslashes are not allowed" };
  if (path.includes("?") || path.includes("#")) {
    return { valid: false, reason: "query and fragment components are not allowed" };
  }

  const segments = path.split("/");
  if (segments.some((segment) => segment.length === 0)) {
    return { valid: false, reason: "path contains an empty segment" };
  }
  if (segments.some((segment) => segment === "." || segment === "..")) {
    return { valid: false, reason: "parent and current-directory segments are not allowed" };
  }
  if (segments.some((segment) => /[:*<>|"]/u.test(segment))) {
    return { valid: false, reason: "platform-specific path segments are not allowed" };
  }
  if (segments.some((segment) => /[ .]$/u.test(segment))) {
    return { valid: false, reason: "path segments may not end with a space or dot" };
  }
  if (
    segments.some((segment) =>
      /^(?:con|prn|aux|nul|clock\$|com[1-9]|lpt[1-9])(?:\..*)?$/iu.test(segment),
    )
  ) {
    return { valid: false, reason: "reserved platform path segments are not allowed" };
  }

  const root = PACK_RESOURCE_ROOTS.find((candidate) => path.startsWith(`${candidate}/`));
  if (root === undefined) {
    return {
      valid: false,
      reason: "path must start with references/, assets/, or scripts/",
    };
  }
  return { valid: true, path, root };
}

interface LinkMatch {
  readonly offset: number;
  readonly target: string;
}

const CODE_BLOCK_BARRIER = "\u0000";

function maskRange(chars: string[], start: number, end: number, replacement = " "): void {
  for (let i = start; i < end; i += 1) {
    if (chars[i] !== "\n") chars[i] = replacement;
  }
}

function isBlankLineStart(chars: readonly string[], newlineIndex: number): boolean {
  let k = newlineIndex + 1;
  while (k < chars.length && (chars[k] === " " || chars[k] === "\t" || chars[k] === "\r")) {
    k += 1;
  }
  return k < chars.length && chars[k] === "\n";
}

function isEscaped(chars: readonly string[], index: number): boolean {
  let backslashes = 0;
  for (let j = index - 1; j >= 0 && chars[j] === "\\"; j -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

/**
 * Mask fenced code blocks and inline code while retaining offsets/newlines.
 * This deliberately handles Markdown's common backtick/tilde forms without
 * trying to become a full Markdown parser.
 */
function maskCode(source: string): string {
  // split("") preserves UTF-16 offsets used by RegExp#matchAll; spreading by
  // code point would shift locations after an astral character (for example an
  // emoji in a Practice heading).
  const chars = source.split("");
  const lines = source.split("\n");
  let offset = 0;
  let closingFence: RegExp | undefined;

  for (const line of lines) {
    if (closingFence === undefined) {
      const opening = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (opening !== null) {
        const marker = opening[1]![0] as "`" | "~";
        closingFence = new RegExp(`^ {0,3}${marker}{${opening[1]!.length},}\\s*$`);
        maskRange(chars, offset, offset + line.length, CODE_BLOCK_BARRIER);
      } else if (/^(?: {4}|\t)/u.test(line)) {
        // CommonMark's indented code block form. A resource-looking link in
        // such a line is code, not an instruction to load a Pack file.
        maskRange(chars, offset, offset + line.length, CODE_BLOCK_BARRIER);
      }
    } else {
      maskRange(chars, offset, offset + line.length, CODE_BLOCK_BARRIER);
      if (closingFence.test(line)) closingFence = undefined;
    }
    offset += line.length + 1;
  }

  // Inline code is processed over the already fence-masked characters and
  // cannot span across fenced/indented code blocks or blank lines (paragraphs).
  // Runs of three or more backticks are fence syntax and are skipped.
  for (let i = 0; i < chars.length;) {
    if (chars[i] !== "`" || isEscaped(chars, i)) {
      i += 1;
      continue;
    }
    let length = 1;
    while (chars[i + length] === "`") length += 1;
    if (length >= 3) {
      i += length;
      continue;
    }
    let closing = -1;
    for (let j = i + length; j < chars.length;) {
      const ch = chars[j];
      if (ch === CODE_BLOCK_BARRIER || (ch === "\n" && isBlankLineStart(chars, j))) {
        break;
      }
      if (ch !== "`") {
        j += 1;
        continue;
      }
      let run = 1;
      while (chars[j + run] === "`") run += 1;
      if (run === length) {
        closing = j;
        break;
      }
      j += run;
    }
    if (closing === -1) {
      i += length;
      continue;
    }
    maskRange(chars, i, closing + length);
    i = closing + length;
  }
  for (let i = 0; i < chars.length; i += 1) {
    if (chars[i] === CODE_BLOCK_BARRIER) chars[i] = " ";
  }
  return chars.join("");
}

function markdownLinkMatches(source: string): LinkMatch[] {
  const masked = maskCode(source);
  const matches: LinkMatch[] = [];
  // Link labels intentionally stay single-line. Resource links are authored
  // as ordinary inline Markdown links; rejecting multiline labels avoids
  // accidentally interpreting arbitrary prose as a target.
  const pattern = /\[[^\]\n]*\]\(\s*(?:<([^>\n]*)>|([^\s)\n]+))/g;
  for (const match of masked.matchAll(pattern)) {
    const target = match[1] ?? match[2];
    if (target === undefined || !target.startsWith("resource:")) continue;
    matches.push({ offset: match.index ?? 0, target });
  }
  return matches;
}

/** Parse real Markdown link targets using the `resource:` scheme. */
export function parseResourceLinks(markdown: string): ResourceLink[] {
  if (!markdown.includes("resource:")) return [];
  const matches = markdownLinkMatches(markdown);
  if (matches.length === 0) return [];
  const links: ResourceLink[] = [];
  let cursor = 0;
  let line = 1;
  let lineStart = 0;
  for (const { offset, target } of matches) {
    for (; cursor < offset; cursor += 1) {
      if (markdown.charCodeAt(cursor) === 10) {
        line += 1;
        lineStart = cursor + 1;
      }
    }
    links.push({
      path: target.slice("resource:".length),
      target,
      line,
      column: offset - lineStart + 1,
    });
  }
  return links;
}

/**
 * Validate resource links and, when supplied, check that each target exists
 * in the Pack's already-scanned regular-file set. This helper is pure and
 * never reads, executes, or otherwise interprets resource contents.
 */
export function validateResourceLinks(
  markdown: string,
  options: {
    readonly sourcePath?: string;
    readonly availablePaths?: ReadonlySet<string>;
  } = {},
): ValidationIssue[] {
  const sourcePath = options.sourcePath ?? "(body)";
  return parseResourceLinks(markdown).flatMap((link) => {
    const location = `${sourcePath}:${link.line}:${link.column}`;
    const pathResult = validateResourcePath(link.path);
    if (!pathResult.valid) {
      return [
        {
          level: "error" as const,
          code: "resource-target-invalid",
          path: location,
          message: `invalid resource target "${link.target}": ${pathResult.reason}`,
        },
      ];
    }
    if (options.availablePaths !== undefined && !options.availablePaths.has(pathResult.path)) {
      return [
        {
          level: "error" as const,
          code: "resource-target-missing",
          path: location,
          message: `resource target "${link.path}" does not exist in the Pack`,
        },
      ];
    }
    return [];
  });
}
