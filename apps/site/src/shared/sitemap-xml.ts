const URLSET_NS = "http://www.sitemaps.org/schemas/sitemap/0.9";
const XHTML_NS = "http://www.w3.org/1999/xhtml";

export interface SitemapDocPage {
  url: string;
  locale?: string;
  slugs?: readonly string[];
  path?: string;
}

export interface SitemapBlogPage {
  url: string;
  locale?: string;
  slugs?: readonly string[];
  path?: string;
  data: {
    date?: string;
    updated?: string;
  };
}

export interface BuildSitemapOptions {
  siteUrl: string;
  languages: readonly string[];
  defaultLanguage: string;
  docsPages: readonly SitemapDocPage[];
  blogPages: readonly SitemapBlogPage[];
}

interface SitemapAlternate {
  hreflang: string;
  href: string;
}

interface SitemapEntry {
  loc: string;
  lastmod?: string;
  alternates: SitemapAlternate[];
}

/** XML-escape text or attribute values for sitemap output. */
function esc(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function normalizePath(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

function canonicalUrl(
  origin: string,
  path: string,
  defaultLanguage: string,
  collapseDefaultPrefix: boolean,
): string {
  const base = origin.replace(/\/+$/, "");
  const normalized = normalizePath(path);

  if (collapseDefaultPrefix) {
    const prefix = `/${defaultLanguage}`;
    if (normalized === prefix) return `${base}/`;
    if (normalized.startsWith(`${prefix}/`)) return `${base}${normalized.slice(prefix.length)}`;
  }

  return `${base}${normalized}`;
}

function buildAlternates(
  byLocale: ReadonlyMap<string, string>,
  languages: readonly string[],
  defaultLanguage: string,
): SitemapAlternate[] {
  if (byLocale.size < 2) return [];

  const result: SitemapAlternate[] = [];
  const seen = new Set<string>();

  for (const lang of languages) {
    const href = byLocale.get(lang);
    if (!href) continue;
    result.push({ hreflang: lang, href });
    seen.add(lang);
  }

  for (const [lang, href] of byLocale) {
    if (seen.has(lang)) continue;
    result.push({ hreflang: lang, href });
  }

  const defaultHref = byLocale.get(defaultLanguage) ?? result[0]?.href;
  if (defaultHref) {
    result.push({ hreflang: "x-default", href: defaultHref });
  }

  return result;
}

function parseDocPageIdentity(
  page: SitemapDocPage,
  defaultLanguage: string,
): { locale: string; slugKey: string } {
  const normalized = normalizePath(page.url);
  const match = /^\/([^/]+)\/docs(?:\/(.*))?$/.exec(normalized);
  const locale = page.locale ?? match?.[1] ?? defaultLanguage;
  const slugKey = page.slugs ? page.slugs.join("/") : (match?.[2] ?? "");
  return { locale, slugKey };
}

function parseBlogPageIdentity(
  page: SitemapBlogPage,
  languages: readonly string[],
  defaultLanguage: string,
): { locale: string; slugKey: string } {
  const normalized = normalizePath(page.url);
  const parts = normalized.split("/").filter(Boolean);
  const hasLocalePrefix = parts.length > 0 && languages.includes(parts[0]);
  const locale = page.locale ?? (hasLocalePrefix ? parts[0] : defaultLanguage);

  if (page.slugs) {
    return { locale, slugKey: page.slugs.join("/") };
  }

  const blogIndex = hasLocalePrefix ? 1 : 0;
  const slugParts = parts[blogIndex] === "blog" ? parts.slice(blogIndex + 1) : parts;
  return { locale, slugKey: slugParts.join("/") };
}

export function buildSitemapXml(options: BuildSitemapOptions): string {
  const { siteUrl, languages, defaultLanguage, docsPages, blogPages } = options;
  const entries = new Map<string, SitemapEntry>();

  const addGroup = (items: ReadonlyArray<{ locale: string; loc: string; lastmod?: string }>) => {
    const byLocale = new Map<string, string>();
    for (const item of items) {
      byLocale.set(item.locale, item.loc);
    }
    const alternates = buildAlternates(byLocale, languages, defaultLanguage);
    for (const item of items) {
      entries.set(item.loc, {
        loc: item.loc,
        ...(item.lastmod ? { lastmod: item.lastmod } : {}),
        alternates,
      });
    }
  };

  // Landing pages: `/` (default) <-> `/zh`
  addGroup(
    languages.map((lang) => ({
      locale: lang,
      loc: canonicalUrl(
        siteUrl,
        lang === defaultLanguage ? "/" : `/${lang}`,
        defaultLanguage,
        true,
      ),
    })),
  );

  // Blog index pages: `/blog` (default) <-> `/zh/blog`
  addGroup(
    languages.map((lang) => ({
      locale: lang,
      loc: canonicalUrl(
        siteUrl,
        lang === defaultLanguage ? "/blog" : `/${lang}/blog`,
        defaultLanguage,
        true,
      ),
    })),
  );

  // Blog posts: paired by slug across published locales, with real `updated ?? date` lastmod.
  // Drop fallback copies whose source `path` matches the default-locale file so untranslated
  // posts do not advertise bogus alternate URLs.
  const blogGroups = new Map<
    string,
    Array<{ locale: string; loc: string; lastmod?: string; path?: string }>
  >();
  for (const page of blogPages) {
    const { locale, slugKey } = parseBlogPageIdentity(page, languages, defaultLanguage);
    const loc = canonicalUrl(siteUrl, page.url, defaultLanguage, true);
    const lastmod = page.data.updated ?? page.data.date;
    const group = blogGroups.get(slugKey) ?? [];
    group.push({ locale, loc, lastmod, path: page.path });
    blogGroups.set(slugKey, group);
  }
  for (const group of blogGroups.values()) {
    const defaultPath = group.find((v) => v.locale === defaultLanguage)?.path;
    const realTranslations = group.filter(
      (v) => v.locale === defaultLanguage || !defaultPath || !v.path || v.path !== defaultPath,
    );
    addGroup(realTranslations);
  }

  // Docs pages: mounted under `/$lang/docs/...` (keep `/en/docs` prefix intact), paired by slug.
  const docGroups = new Map<string, Array<{ locale: string; loc: string; path?: string }>>();
  for (const page of docsPages) {
    const { locale, slugKey } = parseDocPageIdentity(page, defaultLanguage);
    const loc = canonicalUrl(siteUrl, page.url, defaultLanguage, false);
    const group = docGroups.get(slugKey) ?? [];
    group.push({ locale, loc, path: page.path });
    docGroups.set(slugKey, group);
  }
  for (const group of docGroups.values()) {
    const defaultPath = group.find((v) => v.locale === defaultLanguage)?.path;
    const realTranslations = group.filter(
      (v) => v.locale === defaultLanguage || !defaultPath || !v.path || v.path !== defaultPath,
    );
    addGroup(realTranslations);
  }

  const sorted = [...entries.values()].sort((a, b) => (a.loc < b.loc ? -1 : a.loc > b.loc ? 1 : 0));

  const urlBlocks = sorted
    .map((entry) => {
      const lines = [`  <url>`, `    <loc>${esc(entry.loc)}</loc>`];
      if (entry.lastmod) {
        lines.push(`    <lastmod>${esc(entry.lastmod)}</lastmod>`);
      }
      for (const alt of entry.alternates) {
        lines.push(
          `    <xhtml:link rel="alternate" hreflang="${esc(alt.hreflang)}" href="${esc(alt.href)}" />`,
        );
      }
      lines.push(`  </url>`);
      return lines.join("\n");
    })
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="${URLSET_NS}" xmlns:xhtml="${XHTML_NS}">
${urlBlocks}
</urlset>
`;
}
