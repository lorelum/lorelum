import { describe, expect, test } from "bun:test";
import { buildSitemapXml } from "./sitemap-xml";

function extractUrlBlocks(xml: string): Map<string, string> {
  const blocks = new Map<string, string>();
  for (const match of xml.matchAll(/<url>([\s\S]*?)<\/url>/g)) {
    const block = match[1];
    const loc = /<loc>([^<]+)<\/loc>/.exec(block)?.[1];
    if (loc) blocks.set(loc, block);
  }
  return blocks;
}

describe("buildSitemapXml", () => {
  test("declares xhtml namespace, omits fake lastmod on non-blog URLs, and uses real blog dates", () => {
    const xml = buildSitemapXml({
      siteUrl: "https://lorelum.com/",
      languages: ["en", "zh"],
      defaultLanguage: "en",
      docsPages: [
        { url: "/en/docs", locale: "en", slugs: [] },
        { url: "/zh/docs", locale: "zh", slugs: [] },
        { url: "/en/docs/quickstart/", locale: "en", slugs: ["quickstart"] },
      ],
      blogPages: [
        {
          url: "/blog/task-aware-retrieval",
          locale: "en",
          slugs: ["task-aware-retrieval"],
          data: { date: "2026-09-10", updated: "2026-09-22" },
        },
        {
          url: "/zh/blog/task-aware-retrieval/",
          locale: "zh",
          slugs: ["task-aware-retrieval"],
          data: { date: "2026-09-10" },
        },
        {
          url: "/blog/english-only-post",
          locale: "en",
          slugs: ["english-only-post"],
          data: { date: "2026-09-01" },
        },
      ],
    });

    expect(xml).toContain('xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"');
    expect(xml).toContain('xmlns:xhtml="http://www.w3.org/1999/xhtml"');

    const blocks = extractUrlBlocks(xml);

    // Canonical URL format: trailing slash on root only.
    expect([...blocks.keys()]).toEqual([
      "https://lorelum.com/",
      "https://lorelum.com/blog",
      "https://lorelum.com/blog/english-only-post",
      "https://lorelum.com/blog/task-aware-retrieval",
      "https://lorelum.com/en/docs",
      "https://lorelum.com/en/docs/quickstart",
      "https://lorelum.com/zh",
      "https://lorelum.com/zh/blog",
      "https://lorelum.com/zh/blog/task-aware-retrieval",
      "https://lorelum.com/zh/docs",
    ]);

    // Non-blog pages must not emit <lastmod>.
    for (const loc of [
      "https://lorelum.com/",
      "https://lorelum.com/zh",
      "https://lorelum.com/blog",
      "https://lorelum.com/zh/blog",
      "https://lorelum.com/en/docs",
      "https://lorelum.com/en/docs/quickstart",
      "https://lorelum.com/zh/docs",
    ]) {
      expect(blocks.get(loc)).not.toContain("<lastmod>");
    }

    // Blog posts use real `updated ?? date`.
    expect(blocks.get("https://lorelum.com/blog/task-aware-retrieval")).toContain(
      "<lastmod>2026-09-22</lastmod>",
    );
    expect(blocks.get("https://lorelum.com/zh/blog/task-aware-retrieval")).toContain(
      "<lastmod>2026-09-10</lastmod>",
    );
    expect(blocks.get("https://lorelum.com/blog/english-only-post")).toContain(
      "<lastmod>2026-09-01</lastmod>",
    );

    // Paired landing pages emit en, zh, and x-default.
    for (const loc of ["https://lorelum.com/", "https://lorelum.com/zh"]) {
      const block = blocks.get(loc)!;
      expect(block).toContain(
        '<xhtml:link rel="alternate" hreflang="en" href="https://lorelum.com/" />',
      );
      expect(block).toContain(
        '<xhtml:link rel="alternate" hreflang="zh" href="https://lorelum.com/zh" />',
      );
      expect(block).toContain(
        '<xhtml:link rel="alternate" hreflang="x-default" href="https://lorelum.com/" />',
      );
    }

    // Paired blog index pages.
    for (const loc of ["https://lorelum.com/blog", "https://lorelum.com/zh/blog"]) {
      const block = blocks.get(loc)!;
      expect(block).toContain(
        '<xhtml:link rel="alternate" hreflang="en" href="https://lorelum.com/blog" />',
      );
      expect(block).toContain(
        '<xhtml:link rel="alternate" hreflang="zh" href="https://lorelum.com/zh/blog" />',
      );
      expect(block).toContain(
        '<xhtml:link rel="alternate" hreflang="x-default" href="https://lorelum.com/blog" />',
      );
    }

    // Paired blog post emits alternates; single-locale blog post does not.
    for (const loc of [
      "https://lorelum.com/blog/task-aware-retrieval",
      "https://lorelum.com/zh/blog/task-aware-retrieval",
    ]) {
      const block = blocks.get(loc)!;
      expect(block).toContain(
        '<xhtml:link rel="alternate" hreflang="en" href="https://lorelum.com/blog/task-aware-retrieval" />',
      );
      expect(block).toContain(
        '<xhtml:link rel="alternate" hreflang="zh" href="https://lorelum.com/zh/blog/task-aware-retrieval" />',
      );
      expect(block).toContain(
        '<xhtml:link rel="alternate" hreflang="x-default" href="https://lorelum.com/blog/task-aware-retrieval" />',
      );
    }
    expect(blocks.get("https://lorelum.com/blog/english-only-post")).not.toContain("<xhtml:link");

    // Paired docs emit alternates; single-locale doc does not.
    for (const loc of ["https://lorelum.com/en/docs", "https://lorelum.com/zh/docs"]) {
      const block = blocks.get(loc)!;
      expect(block).toContain(
        '<xhtml:link rel="alternate" hreflang="en" href="https://lorelum.com/en/docs" />',
      );
      expect(block).toContain(
        '<xhtml:link rel="alternate" hreflang="zh" href="https://lorelum.com/zh/docs" />',
      );
      expect(block).toContain(
        '<xhtml:link rel="alternate" hreflang="x-default" href="https://lorelum.com/en/docs" />',
      );
    }
    expect(blocks.get("https://lorelum.com/en/docs/quickstart")).not.toContain("<xhtml:link");
  });

  test("infers doc pairing from URL when slugs and locale are omitted", () => {
    const xml = buildSitemapXml({
      siteUrl: "https://lorelum.com",
      languages: ["en", "zh"],
      defaultLanguage: "en",
      docsPages: [{ url: "/en/docs/reference/cli" }, { url: "/zh/docs/reference/cli" }],
      blogPages: [],
    });

    const blocks = extractUrlBlocks(xml);
    expect(blocks.get("https://lorelum.com/en/docs/reference/cli")).toContain(
      '<xhtml:link rel="alternate" hreflang="zh" href="https://lorelum.com/zh/docs/reference/cli" />',
    );
    expect(blocks.get("https://lorelum.com/zh/docs/reference/cli")).toContain(
      '<xhtml:link rel="alternate" hreflang="x-default" href="https://lorelum.com/en/docs/reference/cli" />',
    );
  });

  test("skips inherited default-locale fallback copies in sitemap and hreflang", () => {
    const xml = buildSitemapXml({
      siteUrl: "https://lorelum.com",
      languages: ["en", "zh"],
      defaultLanguage: "en",
      docsPages: [
        { url: "/en/docs/en-only", locale: "en", slugs: ["en-only"], path: "en-only.mdx" },
        { url: "/zh/docs/en-only", locale: "zh", slugs: ["en-only"], path: "en-only.mdx" },
      ],
      blogPages: [
        {
          url: "/en/blog/en-only-post",
          locale: "en",
          slugs: ["en-only-post"],
          path: "en-only-post.mdx",
          data: { date: "2026-10-01" },
        },
        {
          url: "/zh/blog/en-only-post",
          locale: "zh",
          slugs: ["en-only-post"],
          path: "en-only-post.mdx",
          data: { date: "2026-10-01" },
        },
      ],
    });

    expect(xml).toContain("<loc>https://lorelum.com/en/docs/en-only</loc>");
    expect(xml).not.toContain("<loc>https://lorelum.com/zh/docs/en-only</loc>");
    expect(xml).toContain("<loc>https://lorelum.com/blog/en-only-post</loc>");
    expect(xml).not.toContain("<loc>https://lorelum.com/zh/blog/en-only-post</loc>");
  });
});
