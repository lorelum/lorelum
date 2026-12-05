import { createFileRoute } from "@tanstack/react-router";
import { getPublishedBlogPages } from "@/features/blog/server/published-pages";
import { createBlogRssResponse } from "@/features/blog/server/rss";
import { i18n } from "@/shared/i18n/config";

export const Route = createFileRoute("/rss.xml")({
  server: {
    handlers: {
      GET() {
        return createBlogRssResponse(i18n.defaultLanguage, getPublishedBlogPages());
      },
    },
  },
});
