import { describe, expect, test } from "bun:test";
import { buildBlogRssXml, createBlogRssResponse, type RssBlogPage } from "./rss";

const samplePages: RssBlogPage[] = [
  {
    slugs: ["older-en"],
    locale: "en",
    data: {
      title: "Older & <Escaped> \"Post\" '1'",
      description: "Summary with & < > symbols.",
      date: "2026-08-01",
      category: "packs",
      draft: false,
    },
  },
  {
    slugs: ["newer-en"],
    locale: "en",
    data: {
      title: "Newer Post",
      description: "Latest benchmark findings.",
      date: "2026-09-18",
      updated: "2026-09-25",
      category: "benchmark",
      draft: false,
    },
  },
  {
    slugs: ["draft-en"],
    locale: "en",
    data: {
      title: "Draft Post",
      description: "Must not appear in RSS.",
      date: "2026-10-01",
      category: "lorelum",
      draft: true,
    },
  },
  {
    slugs: ["post-zh"],
    locale: "zh",
    data: {
      title: "中文基准报告",
      description: "测量口径与样本规模说明。",
      date: "2026-09-20",
      category: "packs",
      draft: false,
    },
  },
];

describe("blog RSS feed builder", () => {
  test("builds English RSS 2.0 feed sorted newest-first, excluding drafts and other locales", () => {
    const xml = buildBlogRssXml(samplePages, {
      lang: "en",
      siteUrl: "https://lorelum.com/",
    });

    expect(xml).toContain('<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">');
    expect(xml).toContain("<title>Lorelum Developer Blog</title>");
    expect(xml).toContain("<link>https://lorelum.com/blog</link>");
    expect(xml).toContain("<language>en</language>");
    expect(xml).toContain("<lastBuildDate>Fri, 25 Sep 2026 00:00:00 GMT</lastBuildDate>");
    expect(xml).toContain(
      '<atom:link href="https://lorelum.com/rss.xml" rel="self" type="application/rss+xml" />',
    );

    // Excludes drafts and Chinese-only posts.
    expect(xml).not.toContain("draft-en");
    expect(xml).not.toContain("post-zh");

    // Sorted newest-first.
    const newerPos = xml.indexOf("https://lorelum.com/blog/newer-en");
    const olderPos = xml.indexOf("https://lorelum.com/blog/older-en");
    expect(newerPos).toBeGreaterThan(-1);
    expect(olderPos).toBeGreaterThan(newerPos);

    // Item metadata & XML escaping.
    expect(xml).toContain('<guid isPermaLink="true">https://lorelum.com/blog/newer-en</guid>');
    expect(xml).toContain("<pubDate>Fri, 18 Sep 2026 00:00:00 GMT</pubDate>");
    expect(xml).toContain("<category>Benchmark</category>");
    expect(xml).toContain(
      "<title>Older &amp; &lt;Escaped&gt; &quot;Post&quot; &apos;1&apos;</title>",
    );
    expect(xml).toContain("<description>Summary with &amp; &lt; &gt; symbols.</description>");
    expect(xml).toContain("<category>Packs</category>");
  });

  test("builds Chinese RSS 2.0 feed with zh-CN language, /zh/rss.xml self link, and localized labels", () => {
    const xml = buildBlogRssXml(samplePages, {
      lang: "zh",
      siteUrl: "https://lorelum.com",
    });

    expect(xml).toContain("<title>Lorelum 开发者博客</title>");
    expect(xml).toContain("<link>https://lorelum.com/zh/blog</link>");
    expect(xml).toContain("<language>zh-CN</language>");
    expect(xml).toContain("<lastBuildDate>Sun, 20 Sep 2026 00:00:00 GMT</lastBuildDate>");
    expect(xml).toContain(
      '<atom:link href="https://lorelum.com/zh/rss.xml" rel="self" type="application/rss+xml" />',
    );
    expect(xml).toContain('<guid isPermaLink="true">https://lorelum.com/zh/blog/post-zh</guid>');
    expect(xml).toContain("<category>Pack</category>");
    expect(xml).not.toContain("newer-en");
  });

  test("createBlogRssResponse sets application/rss+xml; charset=utf-8 header", async () => {
    const response = createBlogRssResponse("en", samplePages, "https://lorelum.com");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/rss+xml; charset=utf-8");
    expect(await response.text()).toContain('<rss version="2.0"');
  });

  test("excludes inherited default-locale fallback copies from localized RSS feeds", () => {
    const pagesWithFallback: RssBlogPage[] = [
      {
        slugs: ["en-only"],
        locale: "en",
        path: "en-only.mdx",
        data: {
          title: "English Only",
          description: "Not translated yet.",
          date: "2026-10-01",
          category: "lorelum",
          draft: false,
        },
      },
      {
        slugs: ["en-only"],
        locale: "zh",
        path: "en-only.mdx",
        data: {
          title: "English Only",
          description: "Not translated yet.",
          date: "2026-10-01",
          category: "lorelum",
          draft: false,
        },
      },
    ];

    const zhXml = buildBlogRssXml(pagesWithFallback, {
      lang: "zh",
      siteUrl: "https://lorelum.com",
    });
    expect(zhXml).not.toContain("<item>");
  });
});
