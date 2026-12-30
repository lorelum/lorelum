import { expect, test } from "bun:test";
import type { RerankRequest } from "@lorelum/engine";
import { MemoryLogSink, SinkLogEmitter } from "@lorelum/log";
import { resolveProvidersConfig } from "../../config/providers";
import {
  resolveRerankerBinding,
  resolveRerankerConfig,
  type ResolvedRerankerRuntimeConfig,
} from "../../config/reranker";
import { createRerankerService } from "./service";
import type { RerankFetch } from "./types";

const sampleRequest: RerankRequest = {
  query: "Node.js server PDF export blocks event loop",
  limit: 3,
  candidates: [
    {
      practiceId: "frontend.yield-long-tasks",
      stage1Rank: 0,
      cardText: "Pack: modern-web-guidance | Stack: browser\nTitle: Yield Long Tasks",
    },
    {
      practiceId: "backend.avoid-blocking",
      stage1Rank: 1,
      cardText: "Pack: backend-engineering | Stack: node\nTitle: Avoid Blocking Event Loops",
    },
    {
      practiceId: "backend.protect-ingress",
      stage1Rank: 2,
      cardText: "Pack: backend-engineering | Stack: node\nTitle: Protect Ingress With Backpressure",
    },
  ],
};

function runtimeFixture(
  overrides: Partial<ResolvedRerankerRuntimeConfig> = {},
): ResolvedRerankerRuntimeConfig {
  return {
    enabled: true,
    providerName: "deepseek",
    providerType: "responses",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-flash",
    timeoutMs: 3_000,
    candidateWidth: 15,
    ...overrides,
  };
}

test("disabled reranker is a no-op and never issues network requests", async () => {
  let called = false;
  const service = createRerankerService({
    fetchImpl: async () => {
      called = true;
      return new Response("{}");
    },
  });
  expect(service.enabled).toBe(false);
  expect(await service.rerank(sampleRequest)).toEqual([]);
  expect(called).toBe(false);
});

test("Responses API provider sends standard /responses payload, parses ranked_indices, and blends with Stage-1", async () => {
  let capturedUrl = "";
  let capturedAuth: string | null = null as string | null;
  let capturedRedirect: RequestInit["redirect"];
  let capturedBody: Record<string, unknown> | undefined;

  const bound = resolveRerankerBinding(
    resolveRerankerConfig({ enabled: true }),
    resolveProvidersConfig({
      deepseek: { baseUrl: "https://api.deepseek.com/v1/" },
    }),
    { environment: { DEEPSEEK_API_KEY: "sk-test-secret" } },
  );

  const service = createRerankerService({
    ...(bound.runtime === undefined ? {} : { runtime: bound.runtime }),
    ...(bound.apiKey === undefined ? {} : { apiKey: bound.apiKey }),
    fetchImpl: async (url, init) => {
      capturedUrl = url;
      capturedAuth = new Headers(init.headers).get("authorization");
      capturedRedirect = init.redirect;
      capturedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          output: [
            {
              type: "message",
              content: [
                {
                  type: "output_text",
                  text: '```json\n{"ranked_indices":[2, 1, 0]}\n```',
                },
              ],
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });

  const ranked = await service.rerank(sampleRequest);
  expect(capturedUrl).toBe("https://api.deepseek.com/v1/responses");
  expect(capturedAuth).toBe("Bearer sk-test-secret");
  expect(capturedRedirect).toBe("error");
  expect(capturedBody?.model).toBe("deepseek-flash");
  expect(capturedBody?.store).toBe(false);
  expect(capturedBody?.temperature).toBeUndefined();
  expect(ranked.map((item) => item.practiceId)).toEqual([
    "backend.protect-ingress",
    "backend.avoid-blocking",
    "frontend.yield-long-tasks",
  ]);
});

test("Responses API provider accepts output_text, scores format, and explicit /responses URL without auth", async () => {
  let capturedUrl = "";
  let capturedAuth: string | null = "present";

  const service = createRerankerService({
    runtime: runtimeFixture({
      providerName: "local-llm",
      baseUrl: "http://127.0.0.1:8080/v1/responses",
      model: "local-llm",
    }),
    fetchImpl: async (url, init) => {
      capturedUrl = url;
      capturedAuth = new Headers(init.headers).get("authorization");
      return new Response(
        JSON.stringify({
          output_text: '{"scores":[{"index":1,"score":0.95},{"index":2,"score":0.8}]}',
        }),
        { status: 200 },
      );
    },
  });

  const ranked = await service.rerank(sampleRequest);
  expect(capturedUrl).toBe("http://127.0.0.1:8080/v1/responses");
  expect(capturedAuth).toBeNull();
  expect(ranked[0]?.practiceId).toBe("backend.avoid-blocking");
  expect(ranked[1]?.practiceId).toBe("backend.protect-ingress");
  expect(ranked[2]?.practiceId).toBe("frontend.yield-long-tasks");
});

test("HTTP rerank provider posts to /rerank and blends relevance_score results", async () => {
  let capturedUrl = "";
  let capturedRedirect: RequestInit["redirect"];
  let capturedBody: Record<string, unknown> | undefined;

  const service = createRerankerService({
    runtime: runtimeFixture({
      providerName: "local-vllm",
      providerType: "rerank",
      baseUrl: "http://localhost:8000/v1",
      model: "bge-reranker-v2-m3",
    }),
    fetchImpl: async (url, init) => {
      capturedUrl = url;
      capturedRedirect = init.redirect;
      capturedBody = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          results: [
            { index: 2, relevance_score: 0.91 },
            { index: 1, relevance_score: 0.88 },
            { index: 0, relevance_score: 0.05 },
          ],
        }),
        { status: 200 },
      );
    },
  });

  const ranked = await service.rerank(sampleRequest);
  expect(capturedUrl).toBe("http://localhost:8000/v1/rerank");
  expect(capturedRedirect).toBe("error");
  expect(capturedBody?.model).toBe("bge-reranker-v2-m3");
  expect(capturedBody?.query).toBe(sampleRequest.query);
  expect(Array.isArray(capturedBody?.documents)).toBe(true);
  expect(ranked.map((item) => item.practiceId)).toEqual([
    "backend.protect-ingress",
    "backend.avoid-blocking",
    "frontend.yield-long-tasks",
  ]);
});

test("remote errors, invalid output, and timeouts degrade losslessly to Stage-1 without leaking credentials", async () => {
  const sink = new MemoryLogSink();
  const diagnostics = new SinkLogEmitter(sink);
  const secret = "sk-never-log-this-secret";

  const makeService = (fetchImpl: RerankFetch) =>
    createRerankerService({
      runtime: runtimeFixture({ timeoutMs: 100 }),
      apiKey: secret,
      fetchImpl,
      diagnostics,
    });

  // HTTP 500
  expect(
    await makeService(async () => new Response("internal error", { status: 500 })).rerank(
      sampleRequest,
    ),
  ).toEqual([]);

  // Malformed JSON
  expect(
    await makeService(async () => new Response(JSON.stringify({ output_text: "not json" }))).rerank(
      sampleRequest,
    ),
  ).toEqual([]);

  // Timeout
  expect(
    await makeService(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    ).rerank(sampleRequest),
  ).toEqual([]);

  const serializedLogs = JSON.stringify(sink.records);
  expect(sink.records.length).toBe(3);
  expect(serializedLogs).not.toContain(secret);
  expect(serializedLogs).not.toContain(sampleRequest.query);
  expect(sink.records.map((record) => record.context?.reason)).toEqual([
    "http-500",
    "invalid-ranking-json",
    "timeout",
  ]);
});

test("streaming responses exceeding 512 KiB cancel early and degrade losslessly", async () => {
  let chunksEmitted = 0;
  let cancelled = false;
  const chunk = new Uint8Array(128 * 1024).fill(0x61);
  const service = createRerankerService({
    runtime: runtimeFixture(),
    fetchImpl: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            chunksEmitted += 1;
            if (chunksEmitted > 20) {
              controller.close();
              return;
            }
            controller.enqueue(chunk);
          },
          cancel() {
            cancelled = true;
          },
        }),
        { status: 200 },
      ),
  });

  expect(await service.rerank(sampleRequest)).toEqual([]);
  expect(cancelled).toBe(true);
  expect(chunksEmitted).toBeLessThan(10);
});
