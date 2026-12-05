import { describe, expect, test } from "bun:test";
import { siteUrl } from "@/shared/config/site";
import {
  DEFAULT_OG_IMAGE_PATH,
  OG_IMAGE_HEIGHT,
  OG_IMAGE_WIDTH,
  canonicalUrl,
  hreflangLinks,
  jsonLdScript,
  ogLocaleFor,
} from "./seo";

describe("canonicalUrl", () => {
  test("keeps a trailing slash on the root path only", () => {
    expect(canonicalUrl("/")).toBe(`${siteUrl}/`);
    expect(canonicalUrl("")).toBe(`${siteUrl}/`);
  });

  test("strips trailing slashes from non-root paths", () => {
    expect(canonicalUrl("/zh")).toBe(`${siteUrl}/zh`);
    expect(canonicalUrl("/zh/")).toBe(`${siteUrl}/zh`);
    expect(canonicalUrl("/en/docs/")).toBe(`${siteUrl}/en/docs`);
    expect(canonicalUrl("/en/docs/quickstart")).toBe(`${siteUrl}/en/docs/quickstart`);
    expect(canonicalUrl("/blog/task-aware-retrieval/")).toBe(
      `${siteUrl}/blog/task-aware-retrieval`,
    );
  });

  test("normalizes paths missing a leading slash", () => {
    expect(canonicalUrl("zh/blog")).toBe(`${siteUrl}/zh/blog`);
  });
});

describe("ogLocaleFor", () => {
  test("maps supported locales and falls back to the default locale", () => {
    expect(ogLocaleFor("en")).toBe("en_US");
    expect(ogLocaleFor("zh")).toBe("zh_CN");
    expect(ogLocaleFor("fr")).toBe("en_US");
  });
});

describe("hreflangLinks", () => {
  test("emits alternate links for each variant plus x-default", () => {
    expect(
      hreflangLinks(
        [
          { lang: "en", path: "/" },
          { lang: "zh", path: "/zh/" },
        ],
        "/",
      ),
    ).toEqual([
      { rel: "alternate", hrefLang: "en", href: `${siteUrl}/` },
      { rel: "alternate", hrefLang: "zh", href: `${siteUrl}/zh` },
      { rel: "alternate", hrefLang: "x-default", href: `${siteUrl}/` },
    ]);
  });
});

describe("jsonLdScript", () => {
  test("serializes valid JSON-LD and escapes `<` to prevent script breakout", () => {
    const entry = jsonLdScript({
      "@context": "https://schema.org",
      name: "Lorelum </script><img onerror=1>",
    });

    expect(entry.type).toBe("application/ld+json");
    expect(entry.children).not.toContain("<");
    expect(entry.children).toContain("\\u003c/script>");
    expect(JSON.parse(entry.children)).toEqual({
      "@context": "https://schema.org",
      name: "Lorelum </script><img onerror=1>",
    });
  });
});

describe("OG image constants", () => {
  test("match the 1200x630 PNG default asset convention", () => {
    expect(DEFAULT_OG_IMAGE_PATH).toBe("/og/lorelum-og.png");
    expect(OG_IMAGE_WIDTH).toBe("1200");
    expect(OG_IMAGE_HEIGHT).toBe("630");
  });
});
