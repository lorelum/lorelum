import { createFileRoute } from "@tanstack/react-router";
import { siteUrl } from "@/shared/config/site";

export const BLOCKED_CRAWLER_AGENTS = [
  "ClaudeBot",
  "Claude-Web",
  "Claude-User",
  "Claude-SearchBot",
  "anthropic-ai",
] as const;

export function buildRobotsTxt(baseUrl = siteUrl): string {
  const blockedSections = BLOCKED_CRAWLER_AGENTS.map(
    (agent) => `User-agent: ${agent}\nDisallow: /`,
  ).join("\n\n");

  return `${blockedSections}

User-agent: *
Allow: /
Disallow: /api/

Sitemap: ${baseUrl}/sitemap.xml
`;
}

export const Route = createFileRoute("/robots.txt")({
  server: {
    handlers: {
      GET() {
        return new Response(buildRobotsTxt(), {
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      },
    },
  },
});
