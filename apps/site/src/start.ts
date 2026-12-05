import { createMiddleware, createCsrfMiddleware, createStart } from "@tanstack/react-start";
import { isMarkdownPreferred } from "fumadocs-core/negotiation";
import { redirect } from "@tanstack/react-router";
import { encodeMarkdownUrl } from "@/features/docs/content/markdown-url";
import { docsRoute } from "@/shared/config/site";
import { i18n } from "@/shared/i18n/config";

const docsPathSegment = docsRoute.replace(/^\/+|\/+$/g, "");

/**
 * Resolve a docs HTML pathname (`/en/docs/...`, `/zh/docs/...`, or unprefixed
 * `/docs/...`) to its `.md` mirror path for `Accept: text/markdown` clients.
 * Returns `null` for non-docs routes, unsupported locales, and `.md` URLs.
 */
export function resolveMarkdownRedirectPath(pathname: string): string | null {
  if (pathname.replace(/\/+$/, "").endsWith(".md")) return null;

  const segments = pathname.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0) return null;

  let locale: string;
  let slugs: string[];

  if (segments[0] === docsPathSegment) {
    locale = i18n.defaultLanguage;
    slugs = segments.slice(1);
  } else if (
    (i18n.languages as readonly string[]).includes(segments[0]) &&
    segments[1] === docsPathSegment
  ) {
    locale = segments[0];
    slugs = segments.slice(2);
  } else {
    return null;
  }

  return encodeMarkdownUrl(slugs, locale);
}

const csrfMiddleware = createCsrfMiddleware({
  filter: (ctx) => ctx.handlerType === "serverFn",
});

const llmMiddleware = createMiddleware().server(({ next, request }) => {
  if (isMarkdownPreferred(request)) {
    const url = new URL(request.url);
    const markdownPath = resolveMarkdownRedirectPath(url.pathname);
    if (markdownPath) {
      url.pathname = markdownPath;

      // this URL has two representations, selected by `Accept`
      throw redirect({ href: url.href, headers: { Vary: "Accept" } });
    }
  }

  return next();
});

export const startInstance = createStart(() => {
  return {
    requestMiddleware: [csrfMiddleware, llmMiddleware],
  };
});
