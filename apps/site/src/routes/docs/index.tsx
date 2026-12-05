import { createFileRoute, redirect } from "@tanstack/react-router";
import { i18n } from "@/shared/i18n/config";

const targetBase = `/${i18n.defaultLanguage}/docs`;

export const Route = createFileRoute("/docs/")({
  server: {
    handlers: {
      GET: ({ request }) => {
        const { search } = new URL(request.url);
        return new Response(null, {
          status: 301,
          headers: {
            Location: `${targetBase}${search}`,
            Vary: "Accept",
          },
        });
      },
    },
  },
  beforeLoad: ({ location }) => {
    const search = location?.searchStr ?? "";
    const hash = location?.hash ? `#${location.hash}` : "";

    throw redirect({
      href: `${targetBase}${search}${hash}`,
      statusCode: 301,
      headers: { Vary: "Accept" },
    });
  },
});
