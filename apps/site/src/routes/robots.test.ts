import { describe, expect, test } from "bun:test";
import { buildRobotsTxt, Route } from "./robots[.]txt";

const EXPECTED_BLOCKED_AGENTS = [
  "ClaudeBot",
  "Claude-Web",
  "Claude-User",
  "Claude-SearchBot",
  "anthropic-ai",
] as const;

describe("robots.txt", () => {
  test("blocks all five Anthropic crawler agents while keeping default indexing and sitemap", () => {
    const body = buildRobotsTxt("https://lorelum.com");

    for (const agent of EXPECTED_BLOCKED_AGENTS) {
      expect(body).toContain(`User-agent: ${agent}\nDisallow: /`);
    }

    expect(body).toContain("User-agent: *\nAllow: /\nDisallow: /api/");
    expect(body).toContain("Sitemap: https://lorelum.com/sitemap.xml");
  });

  test("GET handler returns text/plain utf-8 response with blocked crawler rules", async () => {
    const handlers = Route.options.server?.handlers as
      | { GET?: () => Response | Promise<Response> }
      | undefined;
    expect(handlers?.GET).toBeFunction();

    const response = await handlers!.GET!();
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");

    const text = await response.text();
    for (const agent of EXPECTED_BLOCKED_AGENTS) {
      expect(text).toContain(`User-agent: ${agent}\nDisallow: /`);
    }
    expect(text).toContain("User-agent: *\nAllow: /\nDisallow: /api/");
    expect(text).toContain("Sitemap: ");
  });
});
