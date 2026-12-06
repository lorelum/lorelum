/* eslint-disable no-await-in-loop -- Independent failure fixtures are checked sequentially. */
import { expect, test } from "bun:test";
import { listReleases } from "./release-client.js";

const target = "darwin-arm64";
function release(
  tag: string,
  options: { draft?: boolean; prerelease?: boolean; assets?: string[] } = {},
) {
  return {
    tag_name: tag,
    draft: options.draft ?? false,
    prerelease: options.prerelease ?? tag.includes("-"),
    html_url: `https://github.com/lorelum/lorelum/releases/tag/${tag}`,
    assets: (options.assets ?? [`lore-${tag.slice(1)}-${target}.tar.gz`, "SHA256SUMS"]).map(
      (name) => ({ name }),
    ),
  };
}

test("reads every page and filters draft, mismatched channel and incomplete assets", async () => {
  const calls: string[] = [];
  const request = async (url: string | URL | Request) => {
    calls.push(String(url));
    if (calls.length === 1)
      return new Response(
        JSON.stringify([
          release("v0.1.0-alpha.3"),
          release("v0.1.0-alpha.9", { draft: true }),
          release("v0.1.0-alpha.8", { assets: ["SHA256SUMS"] }),
          release("junk"),
        ]),
        { headers: { link: '<https://api.github.com/page2>; rel="next"' } },
      );
    return new Response(
      JSON.stringify([release("v0.1.0-alpha.4"), release("v0.1.0", { prerelease: false })]),
    );
  };
  expect((await listReleases("prerelease", target, request)).map((item) => item.version)).toEqual([
    "0.1.0-alpha.3",
    "0.1.0-alpha.4",
    "0.1.0",
  ]);
  expect(calls).toHaveLength(2);
  calls.length = 0;
  expect((await listReleases("stable", target, request)).map((item) => item.version)).toEqual([
    "0.1.0",
  ]);
});

test("never treats failed or malformed later pages as a complete check", async () => {
  for (const second of [new Response("limited", { status: 429 }), new Response("{}")]) {
    let page = 0;
    const request = async () =>
      ++page === 1
        ? new Response(JSON.stringify([release("v0.1.0-alpha.4")]), {
            headers: { link: '<https://api.github.com/page2>; rel="next"' },
          })
        : second;
    expect(listReleases("prerelease", target, request)).rejects.toThrow();
  }
  expect(
    listReleases("prerelease", target, async () => {
      throw new Error("proxy password=secret");
    }),
  ).rejects.toThrow();
  expect(
    listReleases(
      "prerelease",
      target,
      async () => new Response(JSON.stringify([{ tag_name: "v0.1.0", assets: [] }])),
    ),
  ).rejects.toThrow("invalid release metadata");
  expect(
    listReleases(
      "prerelease",
      target,
      async () =>
        new Response("[]", { headers: { link: '<https://invalid.example/page2>; rel="next"' } }),
    ),
  ).rejects.toThrow("invalid release pagination URL");
});

test("uses one caller signal for every page and cancels a stalled response body without a partial list", async () => {
  const controller = new AbortController();
  let calls = 0;
  let signalSecondRequest: (() => void) | undefined;
  const secondRequestStarted = new Promise<void>((resolve) => {
    signalSecondRequest = resolve;
  });
  const request = async (_url: string, init: RequestInit) => {
    expect(init.signal).toBe(controller.signal);
    calls++;
    if (calls === 1)
      return new Response(JSON.stringify([release("v0.1.0-alpha.3")]), {
        headers: { link: '<https://api.github.com/page2>; rel="next"' },
      });
    signalSecondRequest?.();
    const response = new Response("[]");
    Object.defineProperty(response, "json", { value: () => new Promise(() => {}) });
    return response;
  };
  const pending = listReleases("prerelease", target, request, undefined, {
    signal: controller.signal,
  });
  await secondRequestStarted;
  controller.abort(new DOMException("test deadline", "TimeoutError"));
  await expect(pending).rejects.toMatchObject({ name: "TimeoutError" });
  expect(calls).toBe(2);
});

test("classifies GitHub 403 rate limits with reset metadata and falls back anonymously on stale token 401", async () => {
  const resetEpoch = Math.floor(Date.now() / 1000) + 600;
  await expect(
    listReleases(
      "prerelease",
      target,
      async () =>
        new Response("rate limit exceeded", {
          status: 403,
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(resetEpoch),
          },
        }),
    ),
  ).rejects.toMatchObject({
    name: "ReleaseCheckError",
    kind: "rate-limited",
    details: { status: 403 },
  });

  const authHeaders: Array<string | null> = [];
  const releases = await listReleases(
    "prerelease",
    target,
    async (_url, init) => {
      const headers = new Headers(init.headers);
      authHeaders.push(headers.get("authorization"));
      if (authHeaders.length === 1) return new Response("Bad credentials", { status: 401 });
      return new Response(JSON.stringify([release("v0.1.0-alpha.8")]));
    },
    undefined,
    { token: "stale-token" },
  );
  expect(authHeaders).toEqual(["Bearer stale-token", null]);
  expect(releases.map((item) => item.version)).toEqual(["0.1.0-alpha.8"]);

  await expect(
    listReleases(
      "prerelease",
      target,
      async () =>
        new Response("secondary rate limit", {
          status: 403,
          headers: { "x-ratelimit-remaining": "55", "retry-after": "120" },
        }),
    ),
  ).rejects.toMatchObject({
    name: "ReleaseCheckError",
    kind: "rate-limited",
    details: { status: 403, retryAfterSeconds: 120 },
  });
});

test("fails as invalid-response when pagination cap stops with zero candidates and more pages remain", async () => {
  let page = 0;
  await expect(
    listReleases("stable", target, async () => {
      page += 1;
      return new Response(JSON.stringify([]), {
        headers: {
          link: `<https://api.github.com/repos/lorelum/lorelum/releases?page=${page + 1}>; rel="next"`,
        },
      });
    }),
  ).rejects.toMatchObject({
    name: "ReleaseCheckError",
    kind: "invalid-response",
  });
  expect(page).toBe(3);
});
