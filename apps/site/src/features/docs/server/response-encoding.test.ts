import { describe, expect, mock, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

const zhPage = {
  slugs: [],
  url: "/zh/docs",
  locale: "zh",
  data: {
    title: "概述",
    description: "在任务需要时，为 AI Agent 按需检索合适的 Practice 指导。",
    getText: async () => "Lorelum 是面向 AI Agent 的本地知识检索层。",
  },
};

const fakeSource = {
  getPages: () => [zhPage],
  getPage: (slugs: readonly string[], lang?: string) =>
    slugs.length === 0 && lang === "zh" ? zhPage : undefined,
};

mock.module(here("./source.ts"), () => ({
  source: fakeSource,
  getLLMText: async (page: typeof zhPage) =>
    `# ${page.data.title} (${page.url})\n\n${await page.data.getText()}`,
}));

mock.module("fumadocs-core/source", () => ({
  llms: () => ({
    index: () => "# Docs\n\n- [概述](/zh/docs): 按需检索。\n",
  }),
}));

type RouteWithGet<TParams = Record<string, string>> = {
  Route: {
    options: {
      server: {
        handlers: {
          GET: (ctx: { params: TParams }) => Promise<Response> | Response;
        };
      };
    };
  };
};

const markdownRoute = (await import(
  pathToFileURL(here("../../../routes/$lang/docs/{$}[.]md.ts")).href
)) as RouteWithGet<{ lang: string; _splat?: string }>;
const llmsRoute = (await import(
  pathToFileURL(here("../../../routes/llms[.]txt.ts")).href
)) as RouteWithGet;
const llmsFullRoute = (await import(
  pathToFileURL(here("../../../routes/llms-full[.]txt.ts")).href
)) as RouteWithGet;

function parseStaticHeadersFile(raw: string): Map<string, Record<string, string>> {
  const rules = new Map<string, Record<string, string>>();
  let currentPath: string | null = null;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (!/^\s/.test(line)) {
      currentPath = trimmed;
      if (!rules.has(currentPath)) rules.set(currentPath, {});
      continue;
    }
    if (!currentPath) continue;
    const colon = trimmed.indexOf(":");
    if (colon === -1) continue;
    const key = trimmed.slice(0, colon).trim().toLowerCase();
    const value = trimmed.slice(colon + 1).trim();
    rules.get(currentPath)![key] = value;
  }

  return rules;
}

describe("docs UTF-8 response headers", () => {
  test("dynamic docs markdown route sends UTF-8 charset", async () => {
    const response = await markdownRoute.Route.options.server.handlers.GET({
      params: { lang: "zh", _splat: "index.md" },
    });

    expect(response.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    expect(await response.text()).toContain("# 概述 (/zh/docs)");
  });

  test("llms.txt and llms-full.txt explicitly declare UTF-8 charset", async () => {
    const indexResponse = await llmsRoute.Route.options.server.handlers.GET({ params: {} });
    const fullResponse = await llmsFullRoute.Route.options.server.handlers.GET({ params: {} });

    expect(indexResponse.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(fullResponse.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  });

  test("Cloudflare static asset _headers declares UTF-8 for prerendered HTML and Markdown without overriding other assets", () => {
    const headersPath = here("../../../../public/_headers");
    expect(existsSync(headersPath)).toBe(true);

    const rules = parseStaticHeadersFile(readFileSync(headersPath, "utf8"));
    expect(rules.get("/")?.["content-type"]).toBe("text/html; charset=utf-8");
    expect(rules.get("/*/")?.["content-type"]).toBe("text/html; charset=utf-8");
    expect(rules.get("/*.html")?.["content-type"]).toBe("text/html; charset=utf-8");
    expect(rules.get("/*.md")?.["content-type"]).toBe("text/markdown; charset=utf-8");
    expect(rules.get("/*")?.["content-type"]).toBeUndefined();
  });
});
