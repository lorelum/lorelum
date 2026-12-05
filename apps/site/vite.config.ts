import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import react from "@vitejs/plugin-react";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import { defineConfig, type Plugin } from "vite";
import tailwindcss from "@tailwindcss/vite";
import { fumadocsMdx } from "fumadocs-mdx/vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import publicRelease from "./content/public-release.json" with { type: "json" };
import { generateSeoAssets, type SeoAssetGroup } from "./scripts/generate-seo-assets.js";
import { remarkPreserveMarkdownPeek } from "./src/features/docs/content/remark-preserve-markdown-peek.js";
import { remarkPublicRelease } from "./src/features/docs/content/remark-public-release.js";

const DEV_SEO_CACHE_DIR = ".cache/seo-assets";

function resolveDevSeoAssetGroup(pathname: string): SeoAssetGroup | undefined {
  if (pathname === "/og/lorelum-og.png") return "og";
  if (/^\/blog\/covers\/[^/]+\.png$/.test(pathname)) return "covers";
  if (
    pathname === "/favicon.ico" ||
    pathname === "/icon-192.png" ||
    pathname === "/apple-touch-icon.png"
  ) {
    return "icons";
  }
  return undefined;
}

/**
 * Serves build-generated OG images, PNG blog covers, and favicons on demand
 * during `vite dev` so generated binaries do not need to be committed to `public/`.
 */
function seoAssetsDevPlugin(): Plugin {
  const generatedGroups = new Set<SeoAssetGroup>();

  return {
    name: "lorelum-seo-assets-dev",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url ?? "").split("?")[0];
        const group = resolveDevSeoAssetGroup(pathname);
        if (!group) {
          next();
          return;
        }

        const outDir = join(server.config.root, DEV_SEO_CACHE_DIR);
        const filePath = join(outDir, pathname.slice(1));
        if (!generatedGroups.has(group) || !existsSync(filePath)) {
          generateSeoAssets({ outDir, targets: new Set([group]), quiet: true });
          generatedGroups.add(group);
        }

        if (!existsSync(filePath)) {
          next();
          return;
        }

        res.setHeader(
          "Content-Type",
          pathname.endsWith(".ico") ? "image/vnd.microsoft.icon" : "image/png",
        );
        res.end(readFileSync(filePath));
      });
    },
  };
}

export default defineConfig({
  server: {
    port: 3000,
  },
  plugins: [
    seoAssetsDevPlugin(),
    fumadocsMdx({
      globalOptions: {
        mdxOptions: {
          remarkPlugins: [[remarkPublicRelease, publicRelease], remarkPreserveMarkdownPeek],
        },
      },
    }),
    tailwindcss(),
    cloudflare({ viteEnvironment: { name: "ssr" } }),
    tanstackStart({
      prerender: {
        enabled: true,
        autoSubfolderIndex: false,
        // Query states share the canonical page's output path and must not overwrite it.
        // Unprefixed `/docs` routes are permanent redirects to `/en/docs` and must stay dynamic.
        filter: ({ path }) => {
          if (path.includes("?")) return false;
          const pathname = path.split("#")[0];
          return pathname !== "/docs" && !pathname.startsWith("/docs/");
        },
      },
    }),
    react(),
  ],
  resolve: {
    tsconfigPaths: true,
    alias: {
      tslib: "tslib/tslib.es6.js",
    },
  },
});
