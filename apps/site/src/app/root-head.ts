import appCss from "@/styles/app.css?url";

export function getRootHead() {
  return {
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      // `theme-color` is deliberately not here: this pipeline de-duplicates meta
      // tags by `name`, so only one of a light/dark pair would survive. Both live
      // in the document shell instead — see `root-document.tsx`.
    ],
    links: [
      { rel: "stylesheet", href: appCss },
      { rel: "icon", href: "/favicon.ico", sizes: "48x48" },
      {
        rel: "icon",
        type: "image/svg+xml",
        href: "/brand/lorelum-icon.svg",
      },
      {
        rel: "icon",
        type: "image/png",
        sizes: "192x192",
        href: "/icon-192.png",
      },
      {
        rel: "apple-touch-icon",
        sizes: "180x180",
        href: "/apple-touch-icon.png",
      },
      {
        rel: "alternate",
        type: "application/rss+xml",
        title: "Lorelum Blog (English)",
        href: "/rss.xml",
      },
      {
        rel: "alternate",
        type: "application/rss+xml",
        title: "Lorelum 博客 (中文)",
        href: "/zh/rss.xml",
      },
      { rel: "preconnect", href: "https://fonts.googleapis.com" },
      {
        rel: "preconnect",
        href: "https://fonts.gstatic.com",
        crossOrigin: "anonymous" as const,
      },
      {
        rel: "stylesheet",
        href: "https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,300..800&family=JetBrains+Mono:wght@400;500;600&family=Manrope:wght@400;500;600&display=swap",
      },
    ],
  };
}
