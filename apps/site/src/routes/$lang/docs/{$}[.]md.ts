import { createFileRoute } from "@tanstack/react-router";
import { decodeMarkdownUrl } from "@/features/docs/content/markdown-url";
import { getLLMText, source } from "@/features/docs/server/source";
import { i18n } from "@/shared/i18n/config";

function markdownNotFound(): Response {
  return new Response("Not Found", {
    status: 404,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "X-Robots-Tag": "noindex",
    },
  });
}

export const Route = createFileRoute("/$lang/docs/{$}.md")({
  server: {
    handlers: {
      GET: async ({ params }) => {
        if (!(i18n.languages as readonly string[]).includes(params.lang)) {
          return markdownNotFound();
        }
        const { _splat: splat } = params;
        const slugs = decodeMarkdownUrl(splat?.split("/") ?? []);
        const page = source.getPage(slugs, params.lang);
        if (!page) return markdownNotFound();

        return new Response(await getLLMText(page), {
          headers: {
            "Content-Type": "text/markdown; charset=utf-8",
            "X-Robots-Tag": "noindex",
          },
        });
      },
    },
  },
});
