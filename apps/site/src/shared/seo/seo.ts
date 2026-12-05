import { siteUrl } from "@/shared/config/site";
import { i18n } from "@/shared/i18n/config";

export const DEFAULT_OG_IMAGE_PATH = "/og/lorelum-og.png";
export const OG_IMAGE_WIDTH = "1200";
export const OG_IMAGE_HEIGHT = "630";

export type HeadMetaEntry = Record<string, string>;

export interface HeadLink {
  rel: string;
  href: string;
  hrefLang?: string;
}

export interface JsonLdScript {
  type: "application/ld+json";
  children: string;
}

export interface SeoHead {
  meta: HeadMetaEntry[];
  links: HeadLink[];
  scripts?: JsonLdScript[];
}

const OG_LOCALES: Record<string, string> = {
  en: "en_US",
  zh: "zh_CN",
};

/**
 * Normalize a site-relative path to its canonical absolute URL.
 * The root path keeps a single trailing slash (`${siteUrl}/`); every other
 * path omits trailing slashes so canonical, hreflang, and sitemap URLs match.
 */
export function canonicalUrl(path: string): string {
  const withLeadingSlash = path.startsWith("/") ? path : `/${path}`;
  const trimmed = withLeadingSlash.replace(/\/+$/, "");
  return trimmed === "" ? `${siteUrl}/` : `${siteUrl}${trimmed}`;
}

/** Map a site locale code (`en`, `zh`) to its OpenGraph `og:locale` value. */
export function ogLocaleFor(lang: string): string {
  return OG_LOCALES[lang] ?? OG_LOCALES[i18n.defaultLanguage];
}

/** Build `<link rel="alternate" hrefLang="..." href="..." />` entries including `x-default`. */
export function hreflangLinks(
  variants: ReadonlyArray<{ lang: string; path: string }>,
  defaultPath: string,
): Array<{ rel: "alternate"; hrefLang: string; href: string }> {
  return [
    ...variants.map(({ lang, path }) => ({
      rel: "alternate" as const,
      hrefLang: lang,
      href: canonicalUrl(path),
    })),
    {
      rel: "alternate" as const,
      hrefLang: "x-default",
      href: canonicalUrl(defaultPath),
    },
  ];
}

/** Serialize a Schema.org JSON-LD payload into a TanStack Router head script entry. */
export function jsonLdScript(
  data: Record<string, unknown> | Record<string, unknown>[],
): JsonLdScript {
  return {
    type: "application/ld+json",
    children: JSON.stringify(data).replace(/</g, "\\u003c"),
  };
}
