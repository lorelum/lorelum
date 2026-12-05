import { describe, expect, test } from "bun:test";
import { remarkLLMs } from "fumadocs-core/mdx-plugins/remark-llms";
import { remarkPreserveMarkdownPeek } from "./remark-preserve-markdown-peek";

type ProcessorData = Record<string, unknown>;

function runRemarkLLMs(tree: unknown, withFix: boolean): string {
  const store: ProcessorData = {};
  const processor = {
    data: (key?: string) => (key === undefined ? store : store[key]),
  };

  if (withFix) {
    remarkPreserveMarkdownPeek.call(processor as never);
  }

  const file: { data: { markdown?: string } } = { data: {} };
  const transformer = remarkLLMs.call(processor as never, { _data: true }) as (
    node: unknown,
    vfile: unknown,
  ) => void;
  transformer(structuredClone(tree), file);
  return file.data.markdown ?? "";
}

describe("remarkPreserveMarkdownPeek", () => {
  test("prevents Fumadocs stringifier from leaking strong-node encoding onto adjacent phrasing", () => {
    const tree = {
      type: "root",
      children: [
        {
          type: "paragraph",
          children: [
            { type: "text", value: "打包为版本化 " },
            {
              type: "strong",
              children: [{ type: "text", value: "Knowledge Pack（知识包）" }],
            },
            { type: "text", value: "，下文简称 Pack。" },
          ],
        },
        {
          type: "paragraph",
          children: [
            { type: "text", value: "You can also install from " },
            { type: "inlineCode", value: "/plugin" },
            { type: "text", value: " inside a session or via " },
            {
              type: "strong",
              children: [{ type: "text", value: "+ → Plugins → Add plugin" }],
            },
            { type: "text", value: " in the desktop app." },
          ],
        },
        {
          type: "paragraph",
          children: [
            { type: "text", value: "Click " },
            { type: "strong", children: [{ type: "text", value: "+" }] },
            { type: "text", value: " and add " },
            { type: "inlineCode", value: "lorelum/lorelum" },
            { type: "text", value: "." },
          ],
        },
        {
          type: "paragraph",
          children: [
            { type: "text", value: "自动发现并加载，" },
            {
              type: "strong",
              children: [
                { type: "text", value: "不需要单独执行 " },
                { type: "inlineCode", value: "lore pack install" },
              ],
            },
            { type: "text", value: "。" },
          ],
        },
      ],
    };

    const broken = runRemarkLLMs(tree, false);
    expect(broken).toContain("&#x2A;*Knowledge Pack（知识包）**");
    expect(broken).toContain("`/plugin&#x60;");

    const fixed = runRemarkLLMs(tree, true);
    expect(fixed).not.toMatch(/&#x[0-9A-Fa-f]+;/);
    expect(fixed).toContain("**Knowledge Pack（知识包）**，下文简称 Pack。");
    expect(fixed).toContain("`/plugin` inside a session or via **+ → Plugins → Add plugin**");
    expect(fixed).toContain("Click **+** and add `lorelum/lorelum`.");
    expect(fixed).toContain("自动发现并加载，**不需要单独执行 `lore pack install`**。");
  });

  test("preserves block separators when a document contains top-level raw HTML", () => {
    const tree = {
      type: "root",
      children: [
        { type: "heading", depth: 1, children: [{ type: "text", value: "Install" }] },
        { type: "html", value: "<div>Tip</div>" },
        { type: "paragraph", children: [{ type: "text", value: "Run the installer." }] },
      ],
    };

    const output = runRemarkLLMs(tree, true).trim();
    expect(output).toBe("# Install\n\n<div>Tip</div>\n\nRun the installer.");
  });
});
