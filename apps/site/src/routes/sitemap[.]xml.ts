import { createFileRoute } from "@tanstack/react-router";
import { source } from "@/features/docs/server/source";
import { getPublishedBlogPages } from "@/features/blog/server/published-pages";
import { i18n } from "@/shared/i18n/config";
import { siteUrl } from "@/shared/config/site";
import { buildSitemapXml } from "@/shared/sitemap-xml";

export const Route = createFileRoute("/sitemap.xml")({
  server: {
    handlers: {
      GET: async () => {
        const body = buildSitemapXml({
          siteUrl,
          languages: i18n.languages,
          defaultLanguage: i18n.defaultLanguage,
          docsPages: source.getPages(),
          blogPages: getPublishedBlogPages(),
        });

        return new Response(body, {
          headers: {
            "content-type": "application/xml; charset=utf-8",
            "cache-control": "public, max-age=3600",
          },
        });
      },
    },
  },
});
