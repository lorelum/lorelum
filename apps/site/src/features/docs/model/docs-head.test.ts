import { describe, expect, test } from "bun:test";
import { siteUrl } from "@/shared/config/site";
import { docsDocumentTitle, docsHead, type DocsHeadPage } from "./docs-head";

function docPage(overrides: Partial<DocsHeadPage> = {}): DocsHeadPage {
  return {
    locale: "en",
    url: "/en/docs/quickstart",
    slugs: ["quickstart"],
    alternateLocale: "zh",
    title: "Quickstart",
    description: "Install Lorelum and retrieve your first Practice.",
    ...overrides,
  };
}

function metaValue(head: ReturnType<typeof docsHead>, key: string): string | undefined {
  return head.meta.find((entry) => entry.name === key || entry.property === key)?.content;
}

function titleOf(head: ReturnType<typeof docsHead>): string | undefined {
  return head.meta.find((entry) => typeof entry.title === "string")?.title;
}

describe("docsDocumentTitle", () => {
  test("uses dedicated documentation titles for the docs root", () => {
    expect(docsDocumentTitle("en", "Overview", [])).toBe("Lorelum Documentation");
    expect(docsDocumentTitle("zh", "概述", [])).toBe("Lorelum 文档");
  });

  test("expands short CLI command names under reference/*", () => {
    expect(docsDocumentTitle("en", "query", ["reference", "query"])).toBe(
      "lore query — CLI Reference | Lorelum",
    );
    expect(docsDocumentTitle("zh", "query", ["reference", "query"])).toBe(
      "lore query — CLI 参考 | Lorelum",
    );
    expect(docsDocumentTitle("en", "get", ["reference", "get"])).toBe(
      "lore get — CLI Reference | Lorelum",
    );
    expect(docsDocumentTitle("en", "Pack format", ["reference", "pack-format"])).toBe(
      "Pack format | Lorelum",
    );
  });

  test("adds integration suffix for host guides without changing regular pages", () => {
    for (const host of ["codex", "claude", "cursor", "omp", "agy", "workbuddy", "zcode"]) {
      expect(docsDocumentTitle("en", "Host", [host])).toBe("Host Integration | Lorelum");
      expect(docsDocumentTitle("zh", "Host", [host])).toBe("Host 接入指南 | Lorelum");
    }
    expect(docsDocumentTitle("en", "Quickstart", ["quickstart"])).toBe("Quickstart | Lorelum");
  });
});

describe("docsHead", () => {
  test("emits canonical, hreflang, OG, Twitter, and JSON-LD for translated docs", () => {
    const head = docsHead("en", docPage());

    expect(titleOf(head)).toBe("Quickstart | Lorelum");
    expect(metaValue(head, "description")).toBe(
      "Install Lorelum and retrieve your first Practice.",
    );
    expect(head.links).toEqual([
      { rel: "canonical", href: `${siteUrl}/en/docs/quickstart` },
      { rel: "alternate", hrefLang: "en", href: `${siteUrl}/en/docs/quickstart` },
      { rel: "alternate", hrefLang: "zh", href: `${siteUrl}/zh/docs/quickstart` },
      { rel: "alternate", hrefLang: "x-default", href: `${siteUrl}/en/docs/quickstart` },
    ]);

    expect(metaValue(head, "og:site_name")).toBe("Lorelum");
    expect(metaValue(head, "og:type")).toBe("article");
    expect(metaValue(head, "og:locale")).toBe("en_US");
    expect(metaValue(head, "og:locale:alternate")).toBe("zh_CN");
    expect(metaValue(head, "og:url")).toBe(`${siteUrl}/en/docs/quickstart`);
    expect(metaValue(head, "og:image")).toBe(`${siteUrl}/og/lorelum-og.png`);
    expect(metaValue(head, "og:image:width")).toBe("1200");
    expect(metaValue(head, "og:image:height")).toBe("630");
    expect(metaValue(head, "twitter:card")).toBe("summary_large_image");
    expect(metaValue(head, "twitter:image")).toBe(`${siteUrl}/og/lorelum-og.png`);

    const parsed = JSON.parse(head.scripts[0]?.children ?? "{}") as {
      "@context": string;
      "@graph": Array<Record<string, unknown>>;
    };
    expect(parsed["@context"]).toBe("https://schema.org");

    const breadcrumb = parsed["@graph"].find((n) => n["@type"] === "BreadcrumbList") as {
      itemListElement: Array<Record<string, unknown>>;
    };
    expect(breadcrumb.itemListElement).toEqual([
      { "@type": "ListItem", position: 1, name: "Home", item: `${siteUrl}/` },
      { "@type": "ListItem", position: 2, name: "Docs", item: `${siteUrl}/en/docs` },
      {
        "@type": "ListItem",
        position: 3,
        name: "Quickstart",
        item: `${siteUrl}/en/docs/quickstart`,
      },
    ]);

    const article = parsed["@graph"].find((n) => n["@type"] === "TechArticle");
    expect(article).toMatchObject({
      "@type": "TechArticle",
      headline: "Quickstart",
      url: `${siteUrl}/en/docs/quickstart`,
      inLanguage: "en",
      image: `${siteUrl}/og/lorelum-og.png`,
    });
  });

  test("omits alternate locale and points x-default to current when untranslated", () => {
    const head = docsHead(
      "zh",
      docPage({
        locale: "zh",
        url: "/zh/docs/zh-only",
        slugs: ["zh-only"],
        alternateLocale: undefined,
        title: "仅中文页",
      }),
    );

    expect(metaValue(head, "og:locale")).toBe("zh_CN");
    expect(metaValue(head, "og:locale:alternate")).toBeUndefined();
    expect(head.links).toEqual([
      { rel: "canonical", href: `${siteUrl}/zh/docs/zh-only` },
      { rel: "alternate", hrefLang: "zh", href: `${siteUrl}/zh/docs/zh-only` },
      { rel: "alternate", hrefLang: "x-default", href: `${siteUrl}/zh/docs/zh-only` },
    ]);
  });

  test("uses a two-level breadcrumb on the docs root", () => {
    const head = docsHead(
      "zh",
      docPage({
        locale: "zh",
        url: "/zh/docs",
        slugs: [],
        alternateLocale: "en",
        title: "概述",
      }),
    );

    expect(titleOf(head)).toBe("Lorelum 文档");
    const parsed = JSON.parse(head.scripts[0]?.children ?? "{}") as {
      "@graph": Array<Record<string, unknown>>;
    };
    const breadcrumb = parsed["@graph"].find((n) => n["@type"] === "BreadcrumbList") as {
      itemListElement: Array<Record<string, unknown>>;
    };
    expect(breadcrumb.itemListElement).toEqual([
      { "@type": "ListItem", position: 1, name: "首页", item: `${siteUrl}/zh` },
      { "@type": "ListItem", position: 2, name: "文档", item: `${siteUrl}/zh/docs` },
    ]);
  });

  test("returns empty head when loaderData is missing so the 404 screen owns title and noindex", () => {
    const head = docsHead("en", undefined);

    expect(head.meta).toEqual([]);
    expect(head.links).toEqual([]);
    expect(head.scripts).toEqual([]);
  });
});
