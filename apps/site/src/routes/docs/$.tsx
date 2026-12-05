import { createFileRoute, redirect } from "@tanstack/react-router";
import { i18n } from "@/shared/i18n/config";

function resolveDocsTarget(rawSplat: string | undefined): string {
  const splat = (rawSplat ?? "").replace(/^\/+|\/+$/g, "");
  return splat ? `/${i18n.defaultLanguage}/docs/${splat}` : `/${i18n.defaultLanguage}/docs`;
}

export const Route = createFileRoute("/docs/$")({
  server: {
    handlers: {
      GET: ({ params, request }) => {
        const { _splat: rawSplat } = params;
        const { search } = new URL(request.url);
        return new Response(null, {
          status: 301,
          headers: {
            Location: `${resolveDocsTarget(rawSplat)}${search}`,
            Vary: "Accept",
          },
        });
      },
    },
  },
  beforeLoad: ({ params, location }) => {
    const { _splat: rawSplat } = params;
    const targetPath = resolveDocsTarget(rawSplat);
    const search = location?.searchStr ?? "";
    const hash = location?.hash ? `#${location.hash}` : "";

    throw redirect({
      href: `${targetPath}${search}${hash}`,
      statusCode: 301,
      headers: { Vary: "Accept" },
    });
  },
});
