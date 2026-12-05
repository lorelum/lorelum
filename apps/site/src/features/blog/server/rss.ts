import { siteUrl } from "@/shared/config/site";
import { i18n } from "@/shared/i18n/config";
import { getStrings } from "@/shared/i18n/legacy-translations";
import type { BlogCategory } from "../content/frontmatter";
import { blogIndexPath, blogPostPath } from "../model/blog-routes";
import { categoryLabelKey } from "../model/category-label";
import { isPostVisible } from "../model/post-visibility";

export interface RssBlogPage {
  slugs: readonly string[];
  locale?: string;
  path?: string;
  data: {
    title: string;
    description: string;
    date: string;
    updated?: string;
    category: BlogCategory;
    draft?: boolean;
  };
}

export interface BuildRssOptions {
  lang: string;
  siteUrl?: string;
}

const RSS_LANGUAGE: Record<string, string> = {
  en: "en",
  zh: "zh-CN",
};

function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function toRfc822Utc(isoDate: string): string {
  return new Date(`${isoDate}T00:00:00Z`).toUTCString();
}

export function blogRssPath(lang: string): string {
  return lang === i18n.defaultLanguage ? "/rss.xml" : `/${lang}/rss.xml`;
}

export function buildBlogRssXml(pages: readonly RssBlogPage[], options: BuildRssOptions): string {
  const { lang } = options;
  const origin = (options.siteUrl ?? siteUrl).replace(/\/+$/, "");
  const t = getStrings(lang);
  const channelLink = `${origin}${blogIndexPath(lang)}`;
  const selfLink = `${origin}${blogRssPath(lang)}`;
  const language = RSS_LANGUAGE[lang] ?? lang;

  // Fumadocs i18n may clone a default-locale file into another locale as a fallback
  // with the same source `path`. Skip those inherited copies so localized feeds only
  // publish real translations.
  const defaultPathBySlug = new Map<string, string>();
  for (const page of pages) {
    const pageLocale = page.locale ?? i18n.defaultLanguage;
    if (pageLocale === i18n.defaultLanguage && page.path) {
      defaultPathBySlug.set(page.slugs.join("/"), page.path);
    }
  }

  const published = pages
    .filter((page) => {
      const pageLocale = page.locale ?? i18n.defaultLanguage;
      if (pageLocale !== lang) return false;
      if (
        lang !== i18n.defaultLanguage &&
        page.path &&
        defaultPathBySlug.get(page.slugs.join("/")) === page.path
      ) {
        return false;
      }
      return isPostVisible({ draft: page.data.draft ?? false, isDevelopment: false });
    })
    .map((page) => ({
      slug: page.slugs.join("/"),
      data: page.data,
    }))
    .sort((a, b) => b.data.date.localeCompare(a.data.date) || a.slug.localeCompare(b.slug));

  const latestDate = published.reduce((max, post) => {
    const candidate = post.data.updated ?? post.data.date;
    return candidate > max ? candidate : max;
  }, "");

  const channelLines = [
    `    <title>${esc(t.blogIndexTitle)}</title>`,
    `    <link>${esc(channelLink)}</link>`,
    `    <description>${esc(t.blogIndexDescription)}</description>`,
    `    <language>${esc(language)}</language>`,
  ];

  if (latestDate) {
    channelLines.push(`    <lastBuildDate>${toRfc822Utc(latestDate)}</lastBuildDate>`);
  }

  channelLines.push(
    `    <atom:link href="${esc(selfLink)}" rel="self" type="application/rss+xml" />`,
  );

  for (const post of published) {
    const postLink = `${origin}${blogPostPath(lang, post.slug)}`;
    const categoryLabel = t[categoryLabelKey(post.data.category)];
    channelLines.push(
      `    <item>`,
      `      <title>${esc(post.data.title)}</title>`,
      `      <link>${esc(postLink)}</link>`,
      `      <guid isPermaLink="true">${esc(postLink)}</guid>`,
      `      <pubDate>${toRfc822Utc(post.data.date)}</pubDate>`,
      `      <category>${esc(categoryLabel)}</category>`,
      `      <description>${esc(post.data.description)}</description>`,
      `    </item>`,
    );
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
${channelLines.join("\n")}
  </channel>
</rss>
`;
}

export function createBlogRssResponse(
  lang: string,
  pages: readonly RssBlogPage[],
  origin: string = siteUrl,
): Response {
  const body = buildBlogRssXml(pages, { lang, siteUrl: origin });
  return new Response(body, {
    headers: {
      "content-type": "application/rss+xml; charset=utf-8",
      "cache-control": "public, max-age=3600",
    },
  });
}
