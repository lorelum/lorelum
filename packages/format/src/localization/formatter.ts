import type { Plugin } from "prettier";
import yaml from "js-yaml";

import { parseFrontmatter, splitFrontmatter } from "../frontmatter/parse";

interface PrettierMarkdown {
  readonly format: typeof import("prettier/standalone").format;
  readonly markdownPlugin: Plugin;
}

let prettierPromise: Promise<PrettierMarkdown> | undefined;

function loadPrettier(): Promise<PrettierMarkdown> {
  prettierPromise ??= Promise.all([
    import("prettier/standalone"),
    import("prettier/plugins/markdown"),
  ])
    .then(([standalone, markdown]) => ({
      format: standalone.format,
      markdownPlugin: ("default" in markdown ? markdown.default : markdown) as Plugin,
    }))
    .catch((error: unknown) => {
      prettierPromise = undefined;
      throw error;
    });
  return prettierPromise;
}

function trimBoundaryBlankLines(value: string): string {
  const lines = value.split("\n");
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start]!.trim() === "") start += 1;
  while (end > start && lines[end - 1]!.trim() === "") end -= 1;
  return start === 0 && end === lines.length ? value : lines.slice(start, end).join("\n");
}

/**
 * Deterministically format a Pack Practice Markdown document. Frontmatter is
 * parsed and emitted with sorted YAML keys, then the complete document is
 * passed through Prettier's Markdown formatter. Files without frontmatter stay
 * plain Markdown (localized files intentionally carry no runtime metadata).
 */
export async function formatPracticeMarkdown(markdown: string): Promise<string> {
  const withoutBom = markdown.charCodeAt(0) === 0xfeff ? markdown.slice(1) : markdown;
  const normalized = withoutBom.replace(/\r\n?/g, "\n");
  const hasFrontmatter = splitFrontmatter(normalized) !== undefined;
  const source = hasFrontmatter
    ? (() => {
        const parsed = parseFrontmatter(normalized);
        const frontmatter = yaml.dump(parsed.data, {
          noRefs: true,
          noCompatMode: true,
          lineWidth: -1,
          sortKeys: true,
        });
        const body = trimBoundaryBlankLines(parsed.content);
        return `---\n${frontmatter}---\n${body ? `\n${body}\n` : ""}`;
      })()
    : normalized;
  const { format, markdownPlugin } = await loadPrettier();
  const result = await format(source, {
    parser: "markdown",
    plugins: [markdownPlugin],
    endOfLine: "lf",
    proseWrap: "always",
    printWidth: 100,
  });
  return result.endsWith("\n") ? result : `${result}\n`;
}
