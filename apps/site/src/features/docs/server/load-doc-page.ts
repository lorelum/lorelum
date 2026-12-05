import { i18n } from "@/shared/i18n/config";
import { encodeMarkdownUrl } from "../content/markdown-url";
import { source } from "./source";

export interface LoadDocsPageInput {
  readonly slugs: string[];
  readonly lang?: string;
}

export interface DocsPageData {
  readonly path: string;
  readonly locale: string;
  readonly url: string;
  readonly slugs: string[];
  readonly alternateLocale?: string;
  readonly title: string;
  readonly description: string;
  readonly markdownUrl: string;
  readonly pageTree: Awaited<ReturnType<typeof source.serializePageTree>>;
}

/**
 * Resolves every server-owned value needed to render a single Docs page.
 * Routes keep transport, server-function registration, and HTTP error
 * semantics; this module only assembles Fumadocs source data.
 */
export async function loadDocsPage({
  slugs,
  lang,
}: LoadDocsPageInput): Promise<DocsPageData | undefined> {
  const page = source.getPage(slugs, lang);
  if (!page) return undefined;

  const locale = page.locale ?? lang ?? i18n.defaultLanguage;
  const alternateLocale = i18n.languages.find((candidate) => {
    if (candidate === locale) return false;
    const candidatePage = source.getPage(page.slugs, candidate);
    // Fumadocs inherits fallback-locale files when a translation is absent,
    // keeping the same source `path`; compare paths so only real translations match.
    return candidatePage !== undefined && candidatePage.path !== page.path;
  });

  return {
    path: page.path,
    locale,
    url: page.url,
    slugs: [...page.slugs],
    ...(alternateLocale === undefined ? {} : { alternateLocale }),
    title: page.data.title,
    description: page.data.description ?? "",
    markdownUrl: encodeMarkdownUrl(page.slugs, page.locale),
    pageTree: await source.serializePageTree(source.getPageTree(lang)),
  };
}
