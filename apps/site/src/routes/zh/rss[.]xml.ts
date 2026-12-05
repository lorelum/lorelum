import { createFileRoute } from "@tanstack/react-router";
import { getPublishedBlogPages } from "@/features/blog/server/published-pages";
import { createBlogRssResponse } from "@/features/blog/server/rss";

export const Route = createFileRoute("/zh/rss.xml")({
  server: {
    handlers: {
      GET() {
        return createBlogRssResponse("zh", getPublishedBlogPages());
      },
    },
  },
});
