import { describe, expect, test } from "bun:test";
import { gitConfig } from "@/shared/config/git";
import { siteUrl } from "@/shared/config/site";
import { landingHead } from "./landing-head";

function metaValue(head: ReturnType<typeof landingHead>, key: string): string | undefined {
  return head.meta.find((entry) => entry.name === key || entry.property === key)?.content;
}

describe("landingHead", () => {
  test("canonicalises English root with a trailing slash and Chinese without one", () => {
    const en = landingHead("en");
    const zh = landingHead("zh");

    expect(en.links.find((l) => l.rel === "canonical")?.href).toBe(`${siteUrl}/`);
    expect(zh.links.find((l) => l.rel === "canonical")?.href).toBe(`${siteUrl}/zh`);
  });

  test("emits hreflang links for en, zh, and x-default", () => {
    const alternates = landingHead("en").links.filter((l) => l.rel === "alternate");

    expect(alternates).toEqual([
      { rel: "alternate", hrefLang: "en", href: `${siteUrl}/` },
      { rel: "alternate", hrefLang: "zh", href: `${siteUrl}/zh` },
      { rel: "alternate", hrefLang: "x-default", href: `${siteUrl}/` },
    ]);
  });

  test("sets og:locale, og:locale:alternate, OG image metadata, and Twitter large image card", () => {
    const en = landingHead("en");
    const zh = landingHead("zh");

    expect(metaValue(en, "og:locale")).toBe("en_US");
    expect(metaValue(en, "og:locale:alternate")).toBe("zh_CN");
    expect(metaValue(zh, "og:locale")).toBe("zh_CN");
    expect(metaValue(zh, "og:locale:alternate")).toBe("en_US");

    expect(metaValue(en, "og:image")).toBe(`${siteUrl}/og/lorelum-og.png`);
    expect(metaValue(en, "og:image:width")).toBe("1200");
    expect(metaValue(en, "og:image:height")).toBe("630");
    expect(metaValue(en, "og:image:alt")).toContain("Lorelum");
    expect(metaValue(en, "twitter:card")).toBe("summary_large_image");
    expect(metaValue(en, "twitter:image")).toBe(`${siteUrl}/og/lorelum-og.png`);
  });

  test("emits JSON-LD @graph with Organization, WebSite, and SoftwareApplication", () => {
    const zh = landingHead("zh");
    expect(zh.scripts).toHaveLength(1);
    expect(zh.scripts[0]?.type).toBe("application/ld+json");

    const parsed = JSON.parse(zh.scripts[0]?.children ?? "{}") as {
      "@context": string;
      "@graph": Array<Record<string, unknown>>;
    };
    expect(parsed["@context"]).toBe("https://schema.org");

    const byType = new Map(parsed["@graph"].map((node) => [node["@type"], node]));
    const org = byType.get("Organization");
    const website = byType.get("WebSite");
    const software = byType.get("SoftwareApplication");
    const repoUrl = `https://github.com/${gitConfig.user}/${gitConfig.repo}`;

    expect(org).toMatchObject({
      name: "Lorelum",
      url: `${siteUrl}/`,
      sameAs: [repoUrl],
    });
    expect(website).toMatchObject({
      name: "Lorelum",
      url: `${siteUrl}/zh`,
      inLanguage: "zh",
    });
    expect(software).toMatchObject({
      name: "Lorelum",
      applicationCategory: "DeveloperApplication",
      inLanguage: "zh",
      license: "https://www.apache.org/licenses/LICENSE-2.0",
      isAccessibleForFree: true,
      sameAs: [repoUrl],
    });
  });
});
