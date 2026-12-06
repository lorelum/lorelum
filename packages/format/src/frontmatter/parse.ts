import yaml from "js-yaml";

/**
 * This module is the workspace's single YAML dependency point. Both
 * `parseFrontmatter` and `parseYaml` run the same guarded js-yaml engine;
 * switching YAML libraries (per ADR 0002) means changing this one file and
 * `@lorelum/format`'s declared dependency, nothing else.
 */

// Pack files are external input. js-yaml 4.x never instantiates custom JS
// types and bounds merge keys, but it resolves aliases lazily — a bomb
// document parses fine and only explodes on the first full traversal by a
// consumer. These guardrails reject both bomb shapes before that happens.
const MAX_YAML_INPUT_BYTES = 512 * 1024;
const MAX_ALIAS_REUSES = 16;
const MAX_STRUCTURE_NODES = 100_000;
const MAX_STRUCTURE_DEPTH = 64;
const OPENING_DELIMITER = /^---(?:yaml)?[ \t]*(?:\r\n|\n|\r)/i;
const utf8Encoder = new TextEncoder();

function assertInputSize(text: string): void {
  // Fast bounds avoid encoding on almost every call: each UTF-16 code unit
  // encodes to 1..3 UTF-8 bytes (a surrogate pair is 2 code units -> 4 bytes).
  if (text.length > MAX_YAML_INPUT_BYTES) {
    throw new RangeError(`YAML input exceeds ${MAX_YAML_INPUT_BYTES} bytes`);
  }
  if (text.length * 3 <= MAX_YAML_INPUT_BYTES) return;
  if (utf8Encoder.encode(text).length > MAX_YAML_INPUT_BYTES) {
    throw new RangeError(`YAML input exceeds ${MAX_YAML_INPUT_BYTES} bytes`);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Reject documents whose shared subtrees would expand exponentially on
 * traversal. A parsed object may be re-reached via YAML aliases at most
 * `MAX_ALIAS_REUSES` times (its first definition visit does not count);
 * normal Pack files never share subtrees, so this only ever trips on alias
 * bombs.
 */
function assertAliasBudget(value: unknown): void {
  const visits = new Map<object, number>();
  let nodes = 0;
  function walk(node: unknown, depth: number): void {
    if (typeof node !== "object" || node === null) return;
    if (depth > MAX_STRUCTURE_DEPTH) {
      throw new RangeError("YAML document exceeds the nesting depth budget");
    }
    const previous = visits.get(node);
    if (previous !== undefined) {
      // previous counts total visits including the first; reuse budget is
      // exhausted when the next visit would be the (MAX_ALIAS_REUSES + 1)th.
      if (previous > MAX_ALIAS_REUSES) {
        throw new RangeError("YAML document exceeds the alias reference budget");
      }
      visits.set(node, previous + 1);
    } else {
      visits.set(node, 1);
    }
    nodes += 1;
    if (nodes > MAX_STRUCTURE_NODES) {
      throw new RangeError("YAML document exceeds the structure node budget");
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
    } else {
      const record = node as Record<string, unknown>;
      for (const key of Object.keys(record)) walk(record[key], depth + 1);
    }
  }
  walk(value, 0);
}

/**
 * Result of parsing a markdown file with YAML frontmatter.
 */
export interface ParsedFrontmatter {
  /** Parsed YAML frontmatter. Empty object when the file has no frontmatter. */
  data: Record<string, unknown>;
  /** Markdown body after the frontmatter (delimiters stripped). */
  content: string;
}

interface FrontmatterSplit {
  readonly yamlBlock: string;
  readonly content: string;
}

/**
 * Locate a standard YAML-only `---` ... `---` frontmatter block at the start of
 * a Markdown string (ignoring a leading UTF-8 BOM). Rejects language-tagged
 * delimiters such as `---js` or `---json` by treating them as plain body text.
 */
export function splitFrontmatter(markdown: string): FrontmatterSplit | undefined {
  const source = markdown.charCodeAt(0) === 0xfeff ? markdown.slice(1) : markdown;
  const opening = OPENING_DELIMITER.exec(source);
  if (opening === null) return undefined;

  const blockStart = opening[0].length;
  let pos = blockStart;
  let prevLineEnd = blockStart;
  let nextCr = source.indexOf("\r", blockStart);
  while (pos <= source.length) {
    const nl = source.indexOf("\n", pos);
    if (nextCr !== -1 && nextCr < pos) {
      nextCr = source.indexOf("\r", pos);
    }
    const cr = nextCr;
    let lineEnd: number;
    let nextPos: number;
    if (cr !== -1 && (nl === -1 || cr < nl)) {
      lineEnd = cr;
      nextPos = source.charCodeAt(cr + 1) === 10 ? cr + 2 : cr + 1;
    } else if (nl !== -1) {
      lineEnd = nl;
      nextPos = nl + 1;
    } else {
      lineEnd = source.length;
      nextPos = source.length + 1;
    }

    if (
      lineEnd - pos >= 3 &&
      source.charCodeAt(pos) === 45 &&
      source.charCodeAt(pos + 1) === 45 &&
      source.charCodeAt(pos + 2) === 45
    ) {
      let trailingOnlyWhitespace = true;
      for (let i = pos + 3; i < lineEnd; i += 1) {
        const ch = source.charCodeAt(i);
        if (ch !== 32 && ch !== 9) {
          trailingOnlyWhitespace = false;
          break;
        }
      }
      if (trailingOnlyWhitespace) {
        return {
          yamlBlock: pos === blockStart ? "" : source.slice(blockStart, prevLineEnd),
          content: source.slice(Math.min(nextPos, source.length)),
        };
      }
    }
    prevLineEnd = lineEnd;
    pos = nextPos;
  }
  return undefined;
}

/**
 * Parse a markdown string with `---` YAML frontmatter.
 *
 * Uses the same guarded YAML parser as `parseYaml`. Non-YAML delimiters (such
 * as `---js` or `---json`) and unclosed `---` headers are treated as plain
 * Markdown body with empty frontmatter. Non-mapping YAML frontmatter throws a
 * `TypeError`, and malformed YAML propagates the underlying `YAMLException`.
 */
export function parseFrontmatter(markdown: string): ParsedFrontmatter {
  const split = splitFrontmatter(markdown);
  if (split === undefined) {
    const content = markdown.charCodeAt(0) === 0xfeff ? markdown.slice(1) : markdown;
    return { data: {}, content };
  }
  if (split.yamlBlock.trim().length === 0) {
    return { data: {}, content: split.content };
  }
  const parsed = parseYaml(split.yamlBlock);
  if (parsed === undefined) {
    return { data: {}, content: split.content };
  }
  if (!isPlainObject(parsed)) {
    throw new TypeError("Frontmatter must be a YAML mapping");
  }
  return { data: parsed, content: split.content };
}

/** Parse a standalone YAML document used by Pack metadata. */
export function parseYaml(text: string): unknown {
  assertInputSize(text);
  // js-yaml 4.x's `load` is safe by default: no JS-type tags, bounded merge
  // keys, bounded nesting depth. (`safeLoad` was removed in 4.x.)
  const value = yaml.load(text);
  assertAliasBudget(value);
  return value;
}
