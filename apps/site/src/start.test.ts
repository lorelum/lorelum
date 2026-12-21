import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isNotFound, isRedirect } from "@tanstack/react-router";
import { resolveMarkdownRedirectPath } from "./start";
import { Route as langIndexRoute } from "./routes/$lang/index";
import { Route as docsIndexRoute } from "./routes/docs/index";
import { Route as docsSplatRoute } from "./routes/docs/$";
import { Route as robotsRoute } from "./routes/robots[.]txt";

describe("resolveMarkdownRedirectPath", () => {
  test("maps localized docs paths to their markdown mirror", () => {
    expect(resolveMarkdownRedirectPath("/en/docs")).toBe("/en/docs/index.md");
    expect(resolveMarkdownRedirectPath("/en/docs/")).toBe("/en/docs/index.md");
    expect(resolveMarkdownRedirectPath("/en/docs/quickstart")).toBe("/en/docs/quickstart.md");
    expect(resolveMarkdownRedirectPath("/en/docs/quickstart/")).toBe("/en/docs/quickstart.md");
    expect(resolveMarkdownRedirectPath("/zh/docs")).toBe("/zh/docs/index.md");
    expect(resolveMarkdownRedirectPath("/zh/docs/reference/cli")).toBe("/zh/docs/reference/cli.md");
  });

  test("maps unprefixed /docs paths to the default language markdown mirror", () => {
    expect(resolveMarkdownRedirectPath("/docs")).toBe("/en/docs/index.md");
    expect(resolveMarkdownRedirectPath("/docs/")).toBe("/en/docs/index.md");
    expect(resolveMarkdownRedirectPath("/docs/quickstart")).toBe("/en/docs/quickstart.md");
    expect(resolveMarkdownRedirectPath("/docs/reference/cli/")).toBe("/en/docs/reference/cli.md");
  });

  test("ignores markdown paths, non-docs routes, and unsupported locales", () => {
    expect(resolveMarkdownRedirectPath("/en/docs/index.md")).toBeNull();
    expect(resolveMarkdownRedirectPath("/en/docs/quickstart.md")).toBeNull();
    expect(resolveMarkdownRedirectPath("/en/docs/quickstart.md/")).toBeNull();
    expect(resolveMarkdownRedirectPath("/docs/quickstart.md")).toBeNull();
    expect(resolveMarkdownRedirectPath("/")).toBeNull();
    expect(resolveMarkdownRedirectPath("/zh")).toBeNull();
    expect(resolveMarkdownRedirectPath("/blog")).toBeNull();
    expect(resolveMarkdownRedirectPath("/blog/docs")).toBeNull();
    expect(resolveMarkdownRedirectPath("/en/docs-extra")).toBeNull();
    expect(resolveMarkdownRedirectPath("/docs-extra")).toBeNull();
    expect(resolveMarkdownRedirectPath("/fr/docs/quickstart")).toBeNull();
    expect(resolveMarkdownRedirectPath("/api/search")).toBeNull();
  });
});

describe("unprefixed /docs permanent redirects", () => {
  const catchRedirect = (fn: () => unknown): Response => {
    try {
      fn();
    } catch (thrown) {
      if (isRedirect(thrown)) return thrown;
      throw thrown;
    }
    throw new Error("Expected redirect to be thrown");
  };

  test("/docs permanently redirects to /en/docs", () => {
    const beforeLoad = docsIndexRoute.options.beforeLoad as unknown as (ctx: {
      location?: { searchStr?: string; hash?: string };
    }) => void;
    const response = catchRedirect(() =>
      beforeLoad({ location: { searchStr: "?from=nav", hash: "top" } }),
    );

    expect(response.status).toBe(301);
    expect(response.headers.get("location")).toBe("/en/docs?from=nav#top");
  });

  test("/docs/$ permanently redirects to /en/docs/<splat> without trailing slash", () => {
    const beforeLoad = docsSplatRoute.options.beforeLoad as unknown as (ctx: {
      params: { _splat?: string };
      location?: { searchStr?: string; hash?: string };
    }) => void;

    const nested = catchRedirect(() =>
      beforeLoad({
        params: { _splat: "reference/cli/" },
        location: { searchStr: "", hash: "flags" },
      }),
    );
    expect(nested.status).toBe(301);
    expect(nested.headers.get("location")).toBe("/en/docs/reference/cli#flags");

    const empty = catchRedirect(() => beforeLoad({ params: { _splat: "" } }));
    expect(empty.status).toBe(301);
    expect(empty.headers.get("location")).toBe("/en/docs");
  });
});

describe("robots.txt route", () => {
  test("allows crawling, disallows /api/, and advertises sitemap.xml", async () => {
    const get = (
      robotsRoute.options as unknown as { server: { handlers: { GET: () => Response } } }
    ).server.handlers.GET;
    const response = get();
    const body = await response.text();

    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(body).toContain("User-agent: *\nAllow: /\nDisallow: /api/");
    expect(body).toContain("Sitemap: https://lorelum.com/sitemap.xml");
  });
});

describe("/$lang/ locale validation", () => {
  const beforeLoad = langIndexRoute.options.beforeLoad as (ctx: {
    params: { lang: string };
  }) => void;

  test("allows configured locales", () => {
    expect(() => beforeLoad({ params: { lang: "en" } })).not.toThrow();
    expect(() => beforeLoad({ params: { lang: "zh" } })).not.toThrow();
  });

  test("throws notFound for unknown single-segment paths", () => {
    for (const lang of ["nonexistent", "favicon.ico", "de", "robots.txt"]) {
      let thrown: unknown;
      try {
        beforeLoad({ params: { lang } });
      } catch (err) {
        thrown = err;
      }
      expect(isNotFound(thrown)).toBe(true);
    }
  });
});

describe("public/_headers Cloudflare Static Assets matching", () => {
  interface HeaderRule {
    pattern: RegExp;
    unset: string[];
    set: Array<[string, string]>;
  }

  function compileRule(path: string): RegExp {
    const escaped = path
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*")
      .replace(/:[A-Za-z]\w*/g, "[^/]+");
    return new RegExp(`^${escaped}$`);
  }

  function parseRules(raw: string): HeaderRule[] {
    const rules: HeaderRule[] = [];
    let current: HeaderRule | null = null;
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      if (!/^\s/.test(line)) {
        current = { pattern: compileRule(trimmed), unset: [], set: [] };
        rules.push(current);
        continue;
      }
      if (!current) continue;
      if (trimmed.startsWith("! ")) {
        current.unset.push(trimmed.slice(2).trim());
        continue;
      }
      const colon = trimmed.indexOf(":");
      if (colon === -1) continue;
      current.set.push([trimmed.slice(0, colon).trim(), trimmed.slice(colon + 1).trim()]);
    }
    return rules;
  }

  function evaluateHeaders(pathname: string, rules: HeaderRule[]): Headers {
    const headers = new Headers();
    const setNames = new Set<string>();
    for (const rule of rules) {
      if (!rule.pattern.test(pathname)) continue;
      for (const name of rule.unset) {
        headers.delete(name);
      }
      for (const [name, value] of rule.set) {
        if (setNames.has(name.toLowerCase())) {
          headers.append(name, value);
        } else {
          headers.set(name, value);
          setNames.add(name.toLowerCase());
        }
      }
    }
    return headers;
  }

  const raw = readFileSync(fileURLToPath(new URL("../public/_headers", import.meta.url)), "utf8");
  const rules = parseRules(raw);

  test("sets single UTF-8 HTML Content-Type on extensionless canonical routes", () => {
    for (const pathname of [
      "/",
      "/en",
      "/zh",
      "/en/docs",
      "/en/docs/quickstart",
      "/zh/docs",
      "/zh/docs/reference/cli",
      "/blog/task-aware-retrieval",
      "/en/blog/task-aware-retrieval",
      "/zh/blog/task-aware-retrieval",
      "/en/docs/quickstart.html",
      "/blog/task-aware-retrieval.html",
    ]) {
      const headers = evaluateHeaders(pathname, rules);
      expect(headers.get("content-type")).toBe("text/html; charset=utf-8");
    }
  });

  test("sets Markdown UTF-8 and X-Robots-Tag: noindex on .md docs without duplicate headers", () => {
    for (const pathname of ["/en/docs/index.md", "/en/docs/quickstart.md", "/zh/docs/cli.md"]) {
      const headers = evaluateHeaders(pathname, rules);
      expect(headers.get("content-type")).toBe("text/markdown; charset=utf-8");
      expect(headers.get("x-robots-tag")).toBe("noindex");
    }
  });

  test("sets application/rss+xml; charset=utf-8 on RSS feeds", () => {
    for (const pathname of ["/rss.xml", "/zh/rss.xml"]) {
      const headers = evaluateHeaders(pathname, rules);
      expect(headers.get("content-type")).toBe("application/rss+xml; charset=utf-8");
    }
  });

  test("does not override Content-Type for static media, bundles, sitemap, or robots", () => {
    for (const pathname of [
      "/blog/covers/task-aware-retrieval.png",
      "/blog/covers/task-aware-retrieval.svg",
      "/og/lorelum-og.png",
      "/assets/main.js",
      "/brand/lorelum-icon.svg",
      "/logos/agents/codex.svg",
      "/images/avatars/alex.jpg",
      "/favicon.ico",
      "/icon-192.png",
      "/sitemap.xml",
      "/robots.txt",
      "/llms.txt",
    ]) {
      const headers = evaluateHeaders(pathname, rules);
      expect(headers.get("content-type")).toBeNull();
    }
  });
});
