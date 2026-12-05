import { appName } from "@/shared/brand/config";
import { gitConfig } from "@/shared/config/git";
import { siteUrl } from "@/shared/config/site";
import { i18n } from "@/shared/i18n/config";
import {
  DEFAULT_OG_IMAGE_PATH,
  OG_IMAGE_HEIGHT,
  OG_IMAGE_WIDTH,
  type HeadLink,
  type HeadMetaEntry,
  type JsonLdScript,
  canonicalUrl,
  hreflangLinks,
  jsonLdScript,
  ogLocaleFor,
} from "@/shared/seo/seo";

/**
 * Site-wide SEO metadata for the marketing/landing surface, keyed by locale.
 *
 * The route `head` factories in `routes/$lang/index.tsx` and `routes/index.tsx`
 * read from here so the SSR `<title>`, `description` and OpenGraph tags render
 * in the page's own language instead of the previous English-only default.
 *
 * `siteUrl` is the canonical deploy origin used for absolute `canonical`,
 * `og:url` and the `robots.txt`/`sitemap.xml` Sitemap directive. It falls back
 * through the runtime-provided Cloudflare Pages URL and then the production
 * `https://lorelum.com` origin so the values stay valid without config; deploy a
 * different origin by setting `SITE_URL` (or `CF_PAGES_URL`) at build time.
 */

export { siteUrl } from "@/shared/config/site";

export interface LandingMeta {
  title: string;
  description: string;
  /** OpenGraph title; defaults to `title` when omitted. */
  ogTitle?: string;
  /** OpenGraph description; defaults to `description` when omitted. */
  ogDescription?: string;
  /** BCP-47 locale for `og:locale` (e.g. `en_US`, `zh_CN`). */
  ogLocale: string;
}

/** SEO metadata per supported locale. Locales without an entry fall back to
 *  the default language's entry via `getLandingMeta`. */
const landingMeta: Record<string, LandingMeta> = {
  en: {
    title: "Lorelum — One Knowledge Layer. Every Coding Agent.",
    description:
      "Retrieve the right engineering Practice at the exact moment of decision. Replace bloated AGENTS.md files, colliding knowledge Skills, and disconnected code-review tools.",
    ogLocale: "en_US",
  },
  zh: {
    title: "Lorelum —— 一套工程知识层，让每个 Agent 在决策瞬间做对",
    description:
      "在做出决定的那一刻按需检索对的工程 Practice。告别膨胀的静态规则、冲突难查的知识型 Skill 与割裂的评审工具，原生支持 7 大编码 Agent。",
    ogLocale: "zh_CN",
  },
};

/** Resolve metadata for a locale, falling back to the default language. */
export function getLandingMeta(locale: string): LandingMeta {
  return landingMeta[locale] ?? landingMeta[i18n.defaultLanguage];
}

function landingPath(locale: string): string {
  return locale === i18n.defaultLanguage ? "/" : `/${locale}`;
}

/**
 * Build the per-language `<head>` block for the landing routes.
 *
 * Shared by `routes/$lang/index.tsx` (localized path) and `routes/index.tsx`
 * (default-language `/`) so the two never drift. `lang` is the resolved locale;
 * the canonical URL points at the unprefixed root for the default language and
 * at the `/lang` path otherwise.
 */
export function landingHead(lang: string): {
  meta: HeadMetaEntry[];
  links: HeadLink[];
  scripts: JsonLdScript[];
} {
  const resolvedLang =
    i18n.languages.find((candidate) => candidate === lang) ?? i18n.defaultLanguage;
  const alternateLang = i18n.languages.find((candidate) => candidate !== resolvedLang);
  const meta = getLandingMeta(resolvedLang);
  const canonical = canonicalUrl(landingPath(lang));
  const title = meta.title;
  const ogTitle = meta.ogTitle ?? title;
  const ogDescription = meta.ogDescription ?? meta.description;
  const ogImage = canonicalUrl(DEFAULT_OG_IMAGE_PATH);
  const repoUrl = `https://github.com/${gitConfig.user}/${gitConfig.repo}`;
  const orgId = `${siteUrl}/#organization`;
  const websiteId = `${siteUrl}/#website`;
  const softwareId = `${siteUrl}/#software`;

  const variants = i18n.languages.map((locale) => ({
    lang: locale,
    path: landingPath(locale),
  }));

  return {
    meta: [
      { title },
      { name: "description", content: meta.description },
      { property: "og:site_name", content: appName },
      { property: "og:type", content: "website" },
      { property: "og:locale", content: ogLocaleFor(resolvedLang) },
      ...(alternateLang
        ? [{ property: "og:locale:alternate", content: ogLocaleFor(alternateLang) }]
        : []),
      { property: "og:title", content: ogTitle },
      { property: "og:description", content: ogDescription },
      { property: "og:url", content: canonical },
      { property: "og:image", content: ogImage },
      { property: "og:image:width", content: OG_IMAGE_WIDTH },
      { property: "og:image:height", content: OG_IMAGE_HEIGHT },
      { property: "og:image:alt", content: ogTitle },
      { name: "twitter:card", content: "summary_large_image" },
      { name: "twitter:title", content: ogTitle },
      { name: "twitter:description", content: ogDescription },
      { name: "twitter:image", content: ogImage },
    ],
    links: [{ rel: "canonical", href: canonical }, ...hreflangLinks(variants, "/")],
    scripts: [
      jsonLdScript({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "Organization",
            "@id": orgId,
            name: appName,
            url: canonicalUrl("/"),
            logo: canonicalUrl("/icon-192.png"),
            sameAs: [repoUrl],
          },
          {
            "@type": "WebSite",
            "@id": websiteId,
            name: appName,
            url: canonical,
            inLanguage: resolvedLang,
            description: meta.description,
            publisher: { "@id": orgId },
          },
          {
            "@type": "SoftwareApplication",
            "@id": softwareId,
            name: appName,
            applicationCategory: "DeveloperApplication",
            operatingSystem: "macOS, Linux, Windows",
            description: meta.description,
            url: canonical,
            inLanguage: resolvedLang,
            license: "https://www.apache.org/licenses/LICENSE-2.0",
            isAccessibleForFree: true,
            downloadUrl: `${repoUrl}/releases`,
            sameAs: [repoUrl],
            offers: {
              "@type": "Offer",
              price: "0",
              priceCurrency: "USD",
            },
            author: { "@id": orgId },
          },
        ],
      }),
    ],
  };
}
