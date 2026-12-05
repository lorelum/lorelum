import { appName } from "@/shared/brand/config";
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
import type { BlogPostData } from "../server/load-blog-post";
import { blogIndexPath, blogPostPath } from "./blog-routes";
import { categoryLabelKey } from "./category-label";

/**
 * Per-route `<head>` factories for the blog surface, shared by the
 * unprefixed default-language routes and the `/$lang` routes so the two never
 * drift. Canonical URLs always point at the unprefixed path for the default
 * language, mirroring the landing convention.
 */

export interface BlogIndexHeadOptions {
  readonly hasSearchQuery?: boolean;
}

interface HeadBlock {
  meta: HeadMetaEntry[];
  links: HeadLink[];
  scripts?: JsonLdScript[];
}

/**
 * Resolve a blog post's OG / Twitter / JSON-LD image URL.
 * SVG covers under `/blog/covers/` map to their rasterized `.png` counterpart
 * for social crawlers while the page itself keeps displaying the SVG.
 */
export function blogOgImageUrl(image: string | undefined): string {
  if (image?.startsWith("/blog/covers/") && image.endsWith(".svg")) {
    return canonicalUrl(`${image.slice(0, -4)}.png`);
  }
  return canonicalUrl(DEFAULT_OG_IMAGE_PATH);
}

export function blogIndexHead(lang: string, options?: BlogIndexHeadOptions): HeadBlock {
  const t = getStrings(lang);
  const title = `${t.navBlog} | ${appName}`;
  const canonical = canonicalUrl(blogIndexPath(lang));
  const ogImage = canonicalUrl(DEFAULT_OG_IMAGE_PATH);
  const resolvedLang =
    i18n.languages.find((candidate) => candidate === lang) ?? i18n.defaultLanguage;
  const alternateLang = i18n.languages.find((candidate) => candidate !== resolvedLang);

  const variants = i18n.languages.map((locale) => ({
    lang: locale,
    path: blogIndexPath(locale),
  }));

  return {
    meta: [
      { title },
      { name: "description", content: t.blogIndexDescription },
      ...(options?.hasSearchQuery ? [{ name: "robots", content: "noindex, follow" }] : []),
      { property: "og:site_name", content: appName },
      { property: "og:type", content: "website" },
      { property: "og:locale", content: ogLocaleFor(lang) },
      ...(alternateLang
        ? [{ property: "og:locale:alternate", content: ogLocaleFor(alternateLang) }]
        : []),
      { property: "og:title", content: title },
      { property: "og:description", content: t.blogIndexDescription },
      { property: "og:url", content: canonical },
      { property: "og:image", content: ogImage },
      { property: "og:image:width", content: OG_IMAGE_WIDTH },
      { property: "og:image:height", content: OG_IMAGE_HEIGHT },
      { property: "og:image:alt", content: title },
      { name: "twitter:card", content: "summary_large_image" },
      { name: "twitter:title", content: title },
      { name: "twitter:description", content: t.blogIndexDescription },
      { name: "twitter:image", content: ogImage },
    ],
    links: [
      { rel: "canonical", href: canonical },
      ...hreflangLinks(variants, blogIndexPath(i18n.defaultLanguage)),
    ],
  };
}

export function blogPostHead(_lang: string, post: BlogPostData | undefined): HeadBlock {
  if (!post) {
    return {
      meta: [],
      links: [],
      scripts: [],
    };
  }

  const locale = post.locale;
  const t = getStrings(locale);
  const canonical = canonicalUrl(blogPostPath(locale, post.slug));
  const ogImage = blogOgImageUrl(post.data.image);
  const section = t[categoryLabelKey(post.data.category)];

  const availableLocales = i18n.languages.filter(
    (candidate) => candidate === locale || candidate === post.alternateLocale,
  );
  const variants = (availableLocales.length > 0 ? availableLocales : [locale]).map(
    (variantLang) => ({
      lang: variantLang,
      path: blogPostPath(variantLang, post.slug),
    }),
  );
  const defaultVariant = variants.find((v) => v.lang === i18n.defaultLanguage);
  const defaultPath = defaultVariant ? defaultVariant.path : blogPostPath(locale, post.slug);
  const homePath = locale === i18n.defaultLanguage ? "/" : `/${locale}`;

  return {
    meta: [
      { title: `${post.data.title} | ${appName}` },
      { name: "description", content: post.data.description },
      { property: "og:site_name", content: appName },
      { property: "og:type", content: "article" },
      { property: "og:locale", content: ogLocaleFor(locale) },
      ...(post.alternateLocale
        ? [{ property: "og:locale:alternate", content: ogLocaleFor(post.alternateLocale) }]
        : []),
      { property: "og:title", content: post.data.title },
      { property: "og:description", content: post.data.description },
      { property: "og:url", content: canonical },
      { property: "og:image", content: ogImage },
      { property: "og:image:width", content: OG_IMAGE_WIDTH },
      { property: "og:image:height", content: OG_IMAGE_HEIGHT },
      { property: "og:image:alt", content: post.data.title },
      { property: "article:published_time", content: post.data.date },
      ...(post.data.updated
        ? [{ property: "article:modified_time", content: post.data.updated }]
        : []),
      { property: "article:section", content: section },
      { name: "twitter:card", content: "summary_large_image" },
      { name: "twitter:title", content: post.data.title },
      { name: "twitter:description", content: post.data.description },
      { name: "twitter:image", content: ogImage },
    ],
    links: [{ rel: "canonical", href: canonical }, ...hreflangLinks(variants, defaultPath)],
    scripts: [
      jsonLdScript({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "BlogPosting",
            headline: post.data.title,
            description: post.data.description,
            datePublished: post.data.date,
            dateModified: post.data.updated ?? post.data.date,
            author: {
              "@type": "Person",
              name: post.data.author,
            },
            publisher: {
              "@type": "Organization",
              name: appName,
              url: canonicalUrl("/"),
              logo: canonicalUrl("/icon-192.png"),
            },
            image: ogImage,
            inLanguage: locale,
            articleSection: section,
            mainEntityOfPage: {
              "@type": "WebPage",
              "@id": canonical,
            },
            url: canonical,
          },
          {
            "@type": "BreadcrumbList",
            itemListElement: [
              {
                "@type": "ListItem",
                position: 1,
                name: t.navHome,
                item: canonicalUrl(homePath),
              },
              {
                "@type": "ListItem",
                position: 2,
                name: t.navBlog,
                item: canonicalUrl(blogIndexPath(locale)),
              },
              {
                "@type": "ListItem",
                position: 3,
                name: post.data.title,
                item: canonical,
              },
            ],
          },
        ],
      }),
    ],
  };
}
