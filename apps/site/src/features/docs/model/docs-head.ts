import { appName } from "@/shared/brand/config";
import { docsRoute } from "@/shared/config/site";
import { i18n } from "@/shared/i18n/config";
import { getStrings } from "@/shared/i18n/legacy-translations";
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
import type { DocsPageData } from "../server/load-doc-page";

export type DocsHeadPage = Pick<
  DocsPageData,
  "locale" | "url" | "slugs" | "alternateLocale" | "title" | "description"
>;

const HOST_GUIDE_SLUGS = new Set(["codex", "claude", "cursor", "omp", "agy", "workbuddy", "zcode"]);
const BARE_CLI_SUBCOMMAND = /^[a-z][a-z0-9-]*$/;

function docsPath(locale: string, slugs: readonly string[]): string {
  return slugs.length === 0
    ? `/${locale}${docsRoute}`
    : `/${locale}${docsRoute}/${slugs.join("/")}`;
}

/** Build a search-friendly `<title>` while keeping the sidebar title unchanged. */
export function docsDocumentTitle(locale: string, title: string, slugs: readonly string[]): string {
  const isZh = locale === "zh";

  if (slugs.length === 0) {
    return isZh ? `${appName} 文档` : `${appName} Documentation`;
  }

  if (slugs[0] === "reference" && BARE_CLI_SUBCOMMAND.test(title)) {
    return isZh
      ? `lore ${title} — CLI 参考 | ${appName}`
      : `lore ${title} — CLI Reference | ${appName}`;
  }

  if (slugs.length === 1 && HOST_GUIDE_SLUGS.has(slugs[0])) {
    return isZh ? `${title} 接入指南 | ${appName}` : `${title} Integration | ${appName}`;
  }

  return `${title} | ${appName}`;
}

export function docsHead(
  _lang: string,
  page: DocsHeadPage | undefined,
): {
  meta: HeadMetaEntry[];
  links: HeadLink[];
  scripts: JsonLdScript[];
} {
  if (!page) {
    return {
      meta: [],
      links: [],
      scripts: [],
    };
  }

  const locale = page.locale;
  const t = getStrings(locale);
  const documentTitle = docsDocumentTitle(locale, page.title, page.slugs);
  const canonical = canonicalUrl(page.url);
  const ogImage = canonicalUrl(DEFAULT_OG_IMAGE_PATH);

  const availableLocales = i18n.languages.filter(
    (candidate) => candidate === locale || candidate === page.alternateLocale,
  );
  const variants = (availableLocales.length > 0 ? availableLocales : [locale]).map(
    (variantLang) => ({
      lang: variantLang,
      path: variantLang === locale ? page.url : docsPath(variantLang, page.slugs),
    }),
  );
  const defaultVariant = variants.find((v) => v.lang === i18n.defaultLanguage);
  const defaultPath = defaultVariant ? defaultVariant.path : page.url;

  const homePath = locale === i18n.defaultLanguage ? "/" : `/${locale}`;
  const docsIndexUrl = canonicalUrl(docsPath(locale, []));
  const breadcrumbs = [
    {
      "@type": "ListItem",
      position: 1,
      name: t.navHome,
      item: canonicalUrl(homePath),
    },
    {
      "@type": "ListItem",
      position: 2,
      name: t.navDocs,
      item: docsIndexUrl,
    },
    ...(page.slugs.length > 0
      ? [
          {
            "@type": "ListItem",
            position: 3,
            name: page.title,
            item: canonical,
          },
        ]
      : []),
  ];

  return {
    meta: [
      { title: documentTitle },
      ...(page.description ? [{ name: "description", content: page.description }] : []),
      { property: "og:site_name", content: appName },
      { property: "og:type", content: "article" },
      { property: "og:locale", content: ogLocaleFor(locale) },
      ...(page.alternateLocale
        ? [{ property: "og:locale:alternate", content: ogLocaleFor(page.alternateLocale) }]
        : []),
      { property: "og:title", content: documentTitle },
      ...(page.description ? [{ property: "og:description", content: page.description }] : []),
      { property: "og:url", content: canonical },
      { property: "og:image", content: ogImage },
      { property: "og:image:width", content: OG_IMAGE_WIDTH },
      { property: "og:image:height", content: OG_IMAGE_HEIGHT },
      { property: "og:image:alt", content: documentTitle },
      { name: "twitter:card", content: "summary_large_image" },
      { name: "twitter:title", content: documentTitle },
      ...(page.description ? [{ name: "twitter:description", content: page.description }] : []),
      { name: "twitter:image", content: ogImage },
    ],
    links: [{ rel: "canonical", href: canonical }, ...hreflangLinks(variants, defaultPath)],
    scripts: [
      jsonLdScript({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "BreadcrumbList",
            itemListElement: breadcrumbs,
          },
          {
            "@type": "TechArticle",
            headline: page.title,
            ...(page.description ? { description: page.description } : {}),
            url: canonical,
            inLanguage: locale,
            image: ogImage,
            mainEntityOfPage: {
              "@type": "WebPage",
              "@id": canonical,
            },
            publisher: {
              "@type": "Organization",
              name: appName,
              url: canonicalUrl("/"),
              logo: canonicalUrl("/icon-192.png"),
            },
          },
        ],
      }),
    ],
  };
}
