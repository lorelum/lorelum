import { expect, test } from "bun:test";
import {
  InvalidQueryRequestError,
  KeywordIndexError,
  KeywordIndexUnavailableError,
  SemanticIndexNotReadyError,
} from "@lorelum/engine";
import { MemoryLogSink, SinkLogEmitter } from "@lorelum/log";

import { createBackendApp } from "../../app";
import { createBackendService } from "../backend/service";
import { EmbeddingError } from "../embedding/errors";
import type { QueryService } from "@lorelum/engine";
import type { ContentAddressedSemanticRuntimePort } from "./content-addressed-semantic-runtime";
import { createContentAddressedSemanticRuntimeStub } from "./content-addressed-semantic-runtime.test-helper";
import { PROTOCOL_VERSION } from "../../protocol/constants";

const secret = "query-controller-test-secret";
const identity = {
  instanceId: "query-controller-test",
  buildIdentity: "query-controller-build",
  protocolVersion: PROTOCOL_VERSION,
} as const;

function request(body: unknown, signal?: AbortSignal): Request {
  return new Request("http://127.0.0.1/internal/v1/query", {
    method: "POST",
    headers: {
      host: "127.0.0.1:26186",
      authorization: `Bearer ${secret}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    ...(signal === undefined ? {} : { signal }),
  });
}

function app(
  keywordQueryService: QueryService,
  semanticRuntime: ContentAddressedSemanticRuntimePort,
  diagnostics?: SinkLogEmitter,
) {
  return createBackendApp({
    backend: createBackendService({
      identity,
      build: {
        toolVersion: "test-version",
        revision: null,
        dirty: null,
        buildKind: "source",
        buildIdentity: identity.buildIdentity,
      },
      secret,
      onStop: () => undefined,
    }),
    keywordQueryService,
    semanticRuntime,
    ...(diagnostics === undefined ? {} : { diagnostics }),
  });
}

test("defaults query mode to semantic and preserves semantic result metadata", async () => {
  const calls: string[] = [];
  const instance = app(
    {
      async query() {
        throw new Error("keyword facade must not be selected");
      },
    },
    createContentAddressedSemanticRuntimeStub({
      async query(root, target, query) {
        calls.push(`${root.rootPath}:${query.text}:${target.retrievalMethod}`);
        return {
          mode: "semantic",
          profileId: "a".repeat(64),
          coverage: "partial",
          ranking: "vector",
          results: [],
        };
      },
    }),
  );

  const response = await instance.handle(
    request({ storageRoot: "/tmp/query-controller", query: { text: "deployment" } }),
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    mode: "semantic",
    profileId: "a".repeat(64),
    coverage: "partial",
    ranking: "vector",
    results: [],
  });
  expect(calls).toEqual(["/tmp/query-controller:deployment:multi-view-vector"]);
});

test("records one trace's declared query evidence without serializing request credentials", async () => {
  const sink = new MemoryLogSink();
  const traceId = "00000000-0000-4000-8000-000000000001" as never;
  const instance = app(
    {
      async query() {
        return { mode: "keyword", results: [] };
      },
    },
    createContentAddressedSemanticRuntimeStub(),
    new SinkLogEmitter(sink),
  );
  const response = await instance.handle(
    new Request("http://127.0.0.1/internal/v1/query", {
      method: "POST",
      headers: {
        host: "127.0.0.1:26186",
        authorization: `Bearer ${secret}`,
        cookie: "session=must-not-serialize",
        "content-type": "application/json",
        "x-lorelum-trace-id": traceId,
      },
      body: JSON.stringify({ storageRoot: "/tmp/query-controller", query: { text: "keep raw" } }),
    }),
  );
  expect(response.status).toBe(200);
  expect(sink.records).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        message: "backend.request.started",
        traceId,
        context: expect.objectContaining({ route: "query", query: "keep raw" }),
      }),
      expect.objectContaining({ message: "trace.request.accepted", traceId }),
      expect.objectContaining({
        message: "backend.request.completed",
        traceId,
        context: expect.objectContaining({ route: "query", method: "POST", status: 200 }),
      }),
    ]),
  );
  expect(JSON.stringify(sink.records)).not.toContain("must-not-serialize");
  expect(JSON.stringify(sink.records)).not.toContain(secret);
});

test("records a controlled failure outcome while withholding credential-like error text", async () => {
  const sink = new MemoryLogSink();
  const traceId = "00000000-0000-4000-8000-000000000014" as never;
  const instance = app(
    {
      async query() {
        throw new Error("Bearer must-not-serialize");
      },
    },
    createContentAddressedSemanticRuntimeStub(),
    new SinkLogEmitter(sink),
  );
  const response = await instance.handle(
    new Request("http://127.0.0.1/internal/v1/query", {
      method: "POST",
      headers: {
        host: "127.0.0.1:26186",
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
        "x-lorelum-trace-id": traceId,
      },
      body: JSON.stringify({
        storageRoot: "/tmp/query-controller",
        query: { text: "failing keyword", mode: "keyword" },
      }),
    }),
  );
  expect(response.status).toBe(500);
  expect(sink.records).toContainEqual(
    expect.objectContaining({
      message: "backend.request.failed",
      traceId,
      context: expect.objectContaining({
        route: "query",
        method: "POST",
        status: 500,
        code: "backend.failed",
      }),
    }),
  );
  expect(JSON.stringify(sink.records)).not.toContain("must-not-serialize");
});

test("explicit keyword mode selects only the keyword facade", async () => {
  const calls: string[] = [];
  const instance = app(
    {
      async query(_root, query) {
        calls.push(query.text);
        return { mode: "keyword", results: [] };
      },
    },
    createContentAddressedSemanticRuntimeStub({
      async query() {
        throw new Error("semantic facade must not be selected");
      },
    }),
  );

  const response = await instance.handle(
    request({
      storageRoot: "/tmp/query-controller",
      query: { text: "deployment", mode: "keyword" },
    }),
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ mode: "keyword", results: [] });
  expect(calls).toEqual(["deployment"]);
});

test("preserves the proven empty reason through keyword and semantic response schemas", async () => {
  const keyword = app(
    {
      async query() {
        return { mode: "keyword", results: [], emptyReason: "corpus-empty" };
      },
    },
    createContentAddressedSemanticRuntimeStub(),
  );
  const keywordResponse = await keyword.handle(
    request({
      storageRoot: "/tmp/query-controller",
      query: { text: "anything", mode: "keyword" },
    }),
  );
  expect(keywordResponse.status).toBe(200);
  expect(await keywordResponse.json()).toEqual({
    mode: "keyword",
    results: [],
    emptyReason: "corpus-empty",
  });

  const semantic = app(
    {
      async query() {
        return { mode: "keyword", results: [] };
      },
    },
    createContentAddressedSemanticRuntimeStub({
      async query() {
        return {
          mode: "semantic",
          profileId: "a".repeat(64),
          coverage: "complete",
          ranking: "rrf60",
          results: [],
          emptyReason: "corpus-empty",
        };
      },
    }),
  );
  const semanticResponse = await semantic.handle(
    request({ storageRoot: "/tmp/query-controller", query: { text: "anything" } }),
  );
  expect(semanticResponse.status).toBe(200);
  expect(await semanticResponse.json()).toEqual({
    mode: "semantic",
    profileId: "a".repeat(64),
    coverage: "complete",
    ranking: "rrf60",
    emptyReason: "corpus-empty",
    results: [],
  });
});

test("maps semantic index readiness failures to a typed remote error", async () => {
  const instance = app(
    {
      async query() {
        return { mode: "keyword", results: [] };
      },
    },
    createContentAddressedSemanticRuntimeStub({
      async query() {
        throw new SemanticIndexNotReadyError();
      },
    }),
  );
  const response = await instance.handle(
    request({ storageRoot: "/tmp/query-controller", query: { text: "deployment" } }),
  );
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ error: { code: "semantic.index-not-ready" } });
});

test("maps a terminal embedding failure and preserves structured resource details", async () => {
  const resource = {
    kind: "native",
    file: "native/darwin-arm64/lore-model",
    check: "missing",
  } as const;
  const instance = app(
    {
      async query() {
        return { mode: "keyword", results: [] };
      },
    },
    createContentAddressedSemanticRuntimeStub({
      async query() {
        throw new EmbeddingError("embedding.native-resource-invalid", undefined, resource);
      },
    }),
  );
  const response = await instance.handle(
    request({ storageRoot: "/tmp/query-controller", query: { text: "deployment" } }),
  );
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({
    error: { code: "embedding.native-resource-invalid", resource },
  });
});

test("maps invalid Engine input before exposing an implementation failure", async () => {
  const instance = app(
    {
      async query() {
        throw new InvalidQueryRequestError();
      },
    },
    createContentAddressedSemanticRuntimeStub(),
  );
  const response = await instance.handle(
    request({
      storageRoot: "/tmp/query-controller",
      query: { text: "deployment", mode: "keyword" },
    }),
  );
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ error: { code: "usage.invalid" } });
});

test("uses the project runtime for partial and indexing query results", async () => {
  const calls: unknown[] = [];
  const runtime: ContentAddressedSemanticRuntimePort = {
    async query(root, context, query) {
      calls.push({ root, context, query });
      return {
        mode: "semantic",
        profileId: "a".repeat(64),
        coverage: "partial",
        ranking: "vector",
        indexedPracticeCount: 1,
        totalPracticeCount: 2,
        operationId: "f47ac10b-58cc-4372-a567-0e02b2c3d479",
        results: [],
      };
    },
    async indexStatus() {
      return { state: "missing", profileId: "a".repeat(64) };
    },
    async build() {
      return { operationId: crypto.randomUUID(), state: "building" };
    },
    async rebuild() {
      return { operationId: crypto.randomUUID(), state: "building" };
    },
    async indexOperation() {
      return undefined;
    },
    async waitForIdle() {},
  };
  const instance = app(
    {
      async query() {
        return { mode: "keyword", results: [] };
      },
    },
    runtime,
  );
  const response = await instance.handle(
    request({
      storageRoot: "/tmp/query-controller",
      query: {
        text: "deployment",
        projectContext: { projectRoot: "/tmp/project", cacheRoot: "/tmp/cache" },
      },
    }),
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    mode: "semantic",
    coverage: "partial",
    ranking: "vector",
    indexedPracticeCount: 1,
    totalPracticeCount: 2,
  });
  expect(calls).toEqual([
    {
      root: { rootPath: "/tmp/query-controller" },
      context: {
        kind: "project",
        projectRoot: "/tmp/project",
        cacheRoot: "/tmp/cache",
        retrievalMethod: "multi-view-vector",
      },
      query: { text: "deployment" },
    },
  ]);
});

test("uses the Store target runtime whenever semantic query supplies a cache root", async () => {
  const calls: unknown[] = [];
  const runtime: ContentAddressedSemanticRuntimePort = {
    async query(root, target, query, policy) {
      calls.push({ root, target, query, policy });
      return {
        state: "indexing",
        operationId: "f47ac10b-58cc-4372-a567-0e02b2c3d479",
        indexedPracticeCount: 50,
        totalPracticeCount: 100,
      };
    },
    async indexStatus() {
      return { state: "missing", profileId: "a".repeat(64) };
    },
    async build() {
      return { operationId: crypto.randomUUID(), state: "building" };
    },
    async rebuild() {
      return { operationId: crypto.randomUUID(), state: "building" };
    },
    async indexOperation() {
      return undefined;
    },
    async waitForIdle() {},
  };
  const instance = app(
    {
      async query() {
        return { mode: "keyword", results: [] };
      },
    },
    runtime,
  );
  const response = await instance.handle(
    request({
      storageRoot: "/tmp/query-controller",
      query: {
        text: "deployment",
        cacheRoot: "/tmp/query-cache",
        maxWaitMs: 5000,
        minCoveragePercent: 80,
      },
    }),
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    state: "indexing",
    operationId: "f47ac10b-58cc-4372-a567-0e02b2c3d479",
    indexedPracticeCount: 50,
    totalPracticeCount: 100,
  });
  expect(calls).toEqual([
    {
      root: { rootPath: "/tmp/query-controller" },
      target: {
        kind: "store",
        cacheRoot: "/tmp/query-cache",
        retrievalMethod: "multi-view-vector",
      },
      query: { text: "deployment" },
      policy: {
        maxWaitMs: 5000,
        minCoveragePercent: 80,
        ranking: "rrf60",
        signal: expect.any(AbortSignal),
      },
    },
  ]);
});

test("selects ranking per semantic request and rejects invalid combinations", async () => {
  const methods: unknown[] = [];
  let keywordCalls = 0;
  const instance = app(
    {
      async query() {
        keywordCalls += 1;
        return { mode: "keyword", results: [] };
      },
    },
    createContentAddressedSemanticRuntimeStub({
      async query(_root, target, _query, policy) {
        methods.push([target.retrievalMethod, policy.ranking]);
        return {
          mode: "semantic",
          profileId: "a".repeat(64),
          coverage: "complete",
          ranking: policy.ranking,
          results: [],
        };
      },
    }),
  );
  const cases = [
    [{}, "multi-view-vector", "rrf60"],
    [{ retrievalMethod: "multi-view-vector" }, "multi-view-vector", "vector"],
    [{ retrievalMethod: "single-vector" }, "single-vector", "vector"],
    [{ retrievalMethod: "multi-view-vector", ranking: "rrf60" }, "multi-view-vector", "rrf60"],
    [{ ranking: "vector" }, "multi-view-vector", "vector"],
  ] as const;
  for (const [options, , ranking] of cases) {
    const response = await instance.handle(
      request({
        storageRoot: "/tmp/method-query",
        query: { text: "Method selection", ...options },
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ coverage: "complete", ranking });
  }
  expect(methods).toEqual(cases.map(([, method, ranking]) => [method, ranking]));
  const invalid = [
    ...["simple", "multi-view", "multiview", null, 1, false, {}].map((retrievalMethod) => ({
      retrievalMethod,
    })),
    { retrievalMethod: "single-vector", ranking: "rrf60" },
    { ranking: "hybrid" },
    { ranking: null },
  ];
  for (const options of invalid) {
    const response = await instance.handle(
      request({
        storageRoot: "/tmp/method-query",
        query: { text: "Method selection", ...options },
      }),
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "usage.invalid" } });
  }
  expect(methods).toHaveLength(cases.length);
  const keyword = await instance.handle(
    request({
      storageRoot: "/tmp/method-query",
      query: { text: "Method selection", mode: "keyword", retrievalMethod: null },
    }),
  );
  expect(keyword.status).toBe(200);
  expect(keywordCalls).toBe(1);
  expect(methods).toHaveLength(cases.length);
});

test.each([
  [new KeywordIndexUnavailableError(), 503, "query.unavailable"],
  [new KeywordIndexError(), 500, "query.failed"],
] as const)("reports an unrecoverable fused keyword failure (%s)", async (error, status, code) => {
  const instance = app(
    {
      async query() {
        throw new Error("Unexpected fallback");
      },
    },
    createContentAddressedSemanticRuntimeStub({
      async query() {
        throw error;
      },
    }),
  );
  const response = await instance.handle(
    request({ storageRoot: "/tmp/query-controller", query: { text: "deployment" } }),
  );
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual({
    error: { code, message: expect.stringContaining("--mode multi-view-vector") },
  });
});

test("returns the preparation ID without a ranking while the model is preparing", async () => {
  const pending = { state: "preparing", preparationId: crypto.randomUUID() } as const;
  const instance = app(
    { query: async () => ({ mode: "keyword", results: [] }) },
    createContentAddressedSemanticRuntimeStub({ query: async () => pending }),
  );
  const response = await instance.handle(
    request({ storageRoot: "/tmp/query-controller", query: { text: "deployment" } }),
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(pending);
});

test("forwards HTTP request abort signal to semanticRuntime.query", async () => {
  let receivedSignal: AbortSignal | undefined;
  const instance = app(
    { query: async () => ({ mode: "keyword", results: [] }) },
    createContentAddressedSemanticRuntimeStub({
      async query(_root, _target, _query, policy) {
        receivedSignal = policy.signal;
        return {
          mode: "semantic",
          ranking: "rrf60",
          profileId: "test-profile",
          results: [],
          coverage: "complete",
        };
      },
    }),
  );
  const abortController = new AbortController();
  const response = await instance.handle(
    request(
      { storageRoot: "/tmp/query-controller", query: { text: "signal" } },
      abortController.signal,
    ),
  );
  expect(response.status).toBe(200);
  expect(receivedSignal).toBeDefined();
  expect(receivedSignal?.aborted).toBe(false);
  abortController.abort(new Error("client closed"));
  expect(receivedSignal?.aborted).toBe(true);
});
