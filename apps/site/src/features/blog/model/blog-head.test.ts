import { describe, expect, test } from "bun:test";
import { siteUrl } from "@/shared/config/site";
import { getStrings } from "@/shared/i18n/legacy-translations";
import type { BlogPostData } from "../server/load-blog-post";
import { blogIndexHead, blogOgImageUrl, blogPostHead } from "./blog-head";

function post(
  overrides: Partial<BlogPostData["data"]> = {},
  meta: Partial<Pick<BlogPostData, "locale" | "alternateLocale" | "slug">> = {},
): BlogPostData {
  return {
    slug: meta.slug ?? "post-a",
    path: "content/blog/post-a.mdx",
    locale: meta.locale ?? "en",
    ...(meta.alternateLocale === undefined ? {} : { alternateLocale: meta.alternateLocale }),
    data: {
      title: "A measured claim",
      description: "What was measured and how.",
      date: "2026-09-18",
      category: "benchmark",
      author: "Yuchao Huang",
      draft: false,
      ...overrides,
    },
  };
}

function canonicalOf(head: { links: Array<{ rel: string; href: string }> }): string | undefined {
  return head.links.find((link) => link.rel === "canonical")?.href;
}

function metaValue(head: { meta: Record<string, string>[] }, key: string): string | undefined {
  return head.meta.find((entry) => entry.name === key || entry.property === key)?.content;
}

/** TanStack's document title is `{ title }`, not `{ name: "title" }`. */
function titleOf(head: { meta: Record<string, string>[] }): string | undefined {
  return head.meta.find((entry) => typeof entry.title === "string")?.title;
}

describe("blogOgImageUrl", () => {
  test("maps SVG covers under /blog/covers/ to PNG and falls back otherwise", () => {
    expect(blogOgImageUrl("/blog/covers/task-aware-retrieval.svg")).toBe(
      `${siteUrl}/blog/covers/task-aware-retrieval.png`,
    );
    expect(blogOgImageUrl(undefined)).toBe(`${siteUrl}/og/lorelum-og.png`);
    expect(blogOgImageUrl("/other/art.svg")).toBe(`${siteUrl}/og/lorelum-og.png`);
  });
});

describe("blogIndexHead", () => {
  test("canonicalises the default language to the unprefixed path", () => {
    expect(canonicalOf(blogIndexHead("en"))).toBe(`${siteUrl}/blog`);
    expect(canonicalOf(blogIndexHead("zh"))).toBe(`${siteUrl}/zh/blog`);
  });

  test("uses the shared index description for both the meta and the page copy", () => {
    // One key feeds the description meta tag and the visible dek, so the two
    // cannot drift apart.
    const head = blogIndexHead("zh");

    expect(metaValue(head, "description")).toBe(getStrings("zh").blogIndexDescription);
  });

  test("never produces an undefined canonical for an unknown locale", () => {
    const canonical = canonicalOf(blogIndexHead("fr"));

    expect(canonical).toBeDefined();
    expect(canonical).toContain("/fr/blog");
  });

  test("emits hreflang, OG image, alternate locale, and Twitter large image tags", () => {
    const head = blogIndexHead("en");

    expect(metaValue(head, "og:site_name")).toBe("Lorelum");
    expect(metaValue(head, "og:locale")).toBe("en_US");
    expect(metaValue(head, "og:locale:alternate")).toBe("zh_CN");
    expect(metaValue(head, "og:image")).toBe(`${siteUrl}/og/lorelum-og.png`);
    expect(metaValue(head, "og:image:width")).toBe("1200");
    expect(metaValue(head, "og:image:height")).toBe("630");
    expect(metaValue(head, "twitter:card")).toBe("summary_large_image");
    expect(metaValue(head, "twitter:image")).toBe(`${siteUrl}/og/lorelum-og.png`);
    expect(metaValue(head, "robots")).toBeUndefined();

    expect(head.links.filter((l) => l.rel === "alternate")).toEqual([
      { rel: "alternate", hrefLang: "en", href: `${siteUrl}/blog` },
      { rel: "alternate", hrefLang: "zh", href: `${siteUrl}/zh/blog` },
      { rel: "alternate", hrefLang: "x-default", href: `${siteUrl}/blog` },
    ]);
  });

  test("emits noindex, follow when a search query is active", () => {
    expect(metaValue(blogIndexHead("en", { hasSearchQuery: true }), "robots")).toBe(
      "noindex, follow",
    );
    expect(metaValue(blogIndexHead("zh", { hasSearchQuery: false }), "robots")).toBeUndefined();
  });
});

describe("blogPostHead", () => {
  test("builds the canonical from the post's locale path plus the slug", () => {
    expect(canonicalOf(blogPostHead("en", post({}, { locale: "en" })))).toBe(
      `${siteUrl}/blog/post-a`,
    );
    expect(canonicalOf(blogPostHead("zh", post({}, { locale: "zh" })))).toBe(
      `${siteUrl}/zh/blog/post-a`,
    );
  });

  test("carries article metadata, mapped PNG cover, and JSON-LD BlogPosting + BreadcrumbList", () => {
    const head = blogPostHead(
      "en",
      post(
        {
          title: "T",
          description: "D",
          date: "2026-01-02",
          updated: "2026-01-10",
          image: "/blog/covers/post-a.svg",
        },
        { locale: "en", alternateLocale: "zh" },
      ),
    );

    expect(titleOf(head)).toBe("T | Lorelum");
    expect(metaValue(head, "og:site_name")).toBe("Lorelum");
    expect(metaValue(head, "og:description")).toBe("D");
    expect(metaValue(head, "og:locale")).toBe("en_US");
    expect(metaValue(head, "og:locale:alternate")).toBe("zh_CN");
    expect(metaValue(head, "og:image")).toBe(`${siteUrl}/blog/covers/post-a.png`);
    expect(metaValue(head, "og:image:width")).toBe("1200");
    expect(metaValue(head, "og:image:height")).toBe("630");
    expect(metaValue(head, "twitter:card")).toBe("summary_large_image");
    expect(metaValue(head, "twitter:image")).toBe(`${siteUrl}/blog/covers/post-a.png`);
    expect(metaValue(head, "article:published_time")).toBe("2026-01-02");
    expect(metaValue(head, "article:modified_time")).toBe("2026-01-10");
    expect(metaValue(head, "article:author")).toBeUndefined();
    expect(metaValue(head, "article:section")).toBe("Benchmark");

    expect(head.links).toEqual([
      { rel: "canonical", href: `${siteUrl}/blog/post-a` },
      { rel: "alternate", hrefLang: "en", href: `${siteUrl}/blog/post-a` },
      { rel: "alternate", hrefLang: "zh", href: `${siteUrl}/zh/blog/post-a` },
      { rel: "alternate", hrefLang: "x-default", href: `${siteUrl}/blog/post-a` },
    ]);

    const parsed = JSON.parse(head.scripts?.[0]?.children ?? "{}") as {
      "@context": string;
      "@graph": Array<Record<string, unknown>>;
    };
    expect(parsed["@context"]).toBe("https://schema.org");

    const posting = parsed["@graph"].find((n) => n["@type"] === "BlogPosting");
    expect(posting).toMatchObject({
      "@type": "BlogPosting",
      headline: "T",
      description: "D",
      datePublished: "2026-01-02",
      dateModified: "2026-01-10",
      image: `${siteUrl}/blog/covers/post-a.png`,
      inLanguage: "en",
      author: { "@type": "Person", name: "Yuchao Huang" },
      mainEntityOfPage: { "@type": "WebPage", "@id": `${siteUrl}/blog/post-a` },
    });

    const breadcrumb = parsed["@graph"].find((n) => n["@type"] === "BreadcrumbList") as {
      itemListElement: Array<Record<string, unknown>>;
    };
    expect(breadcrumb.itemListElement).toEqual([
      { "@type": "ListItem", position: 1, name: "Home", item: `${siteUrl}/` },
      { "@type": "ListItem", position: 2, name: "Blog", item: `${siteUrl}/blog` },
      { "@type": "ListItem", position: 3, name: "T", item: `${siteUrl}/blog/post-a` },
    ]);
  });

  test("omits alternate locale and points x-default to current for single-language posts", () => {
    const head = blogPostHead(
      "zh",
      post({ title: "仅中文文章" }, { locale: "zh", alternateLocale: undefined }),
    );

    expect(metaValue(head, "og:locale")).toBe("zh_CN");
    expect(metaValue(head, "og:locale:alternate")).toBeUndefined();
    expect(metaValue(head, "article:modified_time")).toBeUndefined();
    expect(metaValue(head, "og:image")).toBe(`${siteUrl}/og/lorelum-og.png`);
    expect(head.links).toEqual([
      { rel: "canonical", href: `${siteUrl}/zh/blog/post-a` },
      { rel: "alternate", hrefLang: "zh", href: `${siteUrl}/zh/blog/post-a` },
      { rel: "alternate", hrefLang: "x-default", href: `${siteUrl}/zh/blog/post-a` },
    ]);
  });

  test("returns empty head when the post is missing so BlogNotFound owns title and noindex", () => {
    const head = blogPostHead("en", undefined);

    expect(head.meta).toEqual([]);
    expect(head.links).toEqual([]);
    expect(head.scripts).toEqual([]);
  });

  test("reports the locale of the post it is generated for", () => {
    expect(metaValue(blogPostHead("zh", post({}, { locale: "zh" })), "og:locale")).toBe("zh_CN");
    expect(metaValue(blogPostHead("en", post({}, { locale: "en" })), "og:locale")).toBe("en_US");
  });
});
