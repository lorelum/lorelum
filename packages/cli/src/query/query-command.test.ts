import { expect, test } from "bun:test";

import {
  createQueryService,
  InvalidQueryRequestError,
  KeywordIndexError,
  KeywordIndexUnavailableError,
  StoreBusyError,
  StoreRecoveryRequiredError,
  type QueryResult,
} from "@lorelum/engine";
import type { BackendClient } from "@lorelum/backend/client";
import { BackendRemoteError, EmbeddingError } from "@lorelum/backend/protocol";

import { run as runCli } from "../main.js";
import {
  validateJsonSchema,
  validateProtocolSchema,
} from "../output/protocol-schema.test-helper.js";
import { protocolResponseSchema } from "../output/protocol.js";
import { describeCommand, snapshotCommandDefinitions } from "../registry.js";
import { CliError } from "../runtime/errors.js";
import { createQueryCommand, type QueryCommandServices } from "./query-command.js";
import {
  DEFAULT_QUERY_SETTINGS,
  DEFAULT_SEMANTIC_RETRIEVAL_SETTINGS,
  loadQuerySettings,
  loadQueryTextSettings,
  loadSemanticRetrievalSettings,
  type QueryTextFormat,
} from "./settings.js";

const run = (arguments_: readonly string[], options?: Parameters<typeof runCli>[1]) =>
  runCli(["--json", ...arguments_], options);

const queryResult: QueryResult = {
  mode: "keyword",
  results: [
    {
      practiceId: "sample.react-auth",
      title: "Use the existing authentication service",
      stage: "implementation",
      techStack: ["react", "typescript"],
      appliesWhen: "adding authentication to a React page",
      severity: "warn",
      contentDigest: "a".repeat(64),
    },
  ],
};

async function invoke(
  args: readonly string[],
  queryService: QueryCommandServices["queryService"],
  createClient: QueryCommandServices["createClient"] = async () =>
    ({
      query: async () => ({
        mode: "semantic",
        ranking: "rrf60",
        profileId: "p".repeat(64),
        coverage: "complete",
        results: [],
      }),
    }) as Pick<BackendClient, "query">,
  loadSemanticSettings: QueryCommandServices["loadSemanticSettings"] = async () =>
    DEFAULT_SEMANTIC_RETRIEVAL_SETTINGS,
) {
  const stdout = {
    value: "",
    write(message: string) {
      this.value += message;
    },
  };
  const stderr = {
    value: "",
    write(message: string) {
      this.value += message;
    },
  };
  const definition = createQueryCommand({
    queryService,
    createClient,
    storageRoot: { rootPath: "unused-default" },
    loadSemanticSettings,
  });
  const exitCode = await run(["--json", ...args], {
    registry: snapshotCommandDefinitions([definition]),
    stdout,
    stderr,
  });
  expect(stdout.value.endsWith("\n")).toBe(true);
  expect(stdout.value.trim().split("\n")).toHaveLength(1);
  const response = JSON.parse(stdout.value);
  if (exitCode === 0 || exitCode === 1) {
    expect(stderr.value).toBe("");
  } else expect(stderr.value).toBe("");
  expect(validateProtocolSchema(response, protocolResponseSchema)).toEqual([]);
  return { exitCode, response, definition };
}

test("passes the exact text, parsed top-k, and selected Store root to keyword QueryService", async () => {
  let request: unknown;
  let rootPath = "";
  const result = await invoke(["query", "React auth", "--mode", "keyword", "--top-k", "3"], {
    async query(root, received) {
      rootPath = root.rootPath;
      request = received;
      return queryResult;
    },
  });
  expect(rootPath).toBe("unused-default");
  expect(request).toEqual({ text: "React auth", limit: 3 });
  expect(result.exitCode).toBe(0);
  expect(result.response.data).toEqual(queryResult);
  expect(validateJsonSchema(result.response.data, result.definition.resultSchema)).toEqual([]);
  expect(
    validateJsonSchema({ ...queryResult, ranking: "vector" }, result.definition.resultSchema),
  ).not.toEqual([]);
});

test("query verbose restores complete text and JSON ignores the text view", async () => {
  const stdout = {
    value: "",
    write(message: string) {
      this.value += message;
    },
  };
  const definition = createQueryCommand({
    queryService: {
      async query() {
        return queryResult;
      },
    },
    createClient: async () => {
      throw new Error("keyword query must stay offline");
    },
    storageRoot: { rootPath: "isolated" },
  });
  const registry = snapshotCommandDefinitions([definition]);
  const args = ["query", "React auth", "--mode", "keyword"];
  expect(await runCli(args, { registry, stdout })).toBe(0);
  expect(stdout.value).toContain("mode: keyword");
  expect(stdout.value).toContain("practiceId: sample.react-auth");
  expect(stdout.value).toContain("appliesWhen: adding authentication to a React page");
  expect(stdout.value).not.toContain("title:");
  expect(stdout.value).not.toContain("stage:");
  expect(stdout.value).not.toContain("techStack:");
  expect(stdout.value).not.toContain("contentDigest:");

  stdout.value = "";
  expect(await runCli([...args, "--verbose"], { registry, stdout })).toBe(0);
  expect(stdout.value).toContain("title: Use the existing authentication service");
  expect(stdout.value).toContain("stage: implementation");
  expect(stdout.value).toContain("techStack:");
  expect(stdout.value).toContain("contentDigest: " + "a".repeat(64));
  expect(stdout.value).toContain("severity: warn");

  stdout.value = "";
  expect(await runCli([...args, "--verbose", "--json"], { registry, stdout })).toBe(0);
  expect(JSON.parse(stdout.value).data).toEqual(queryResult);
});

test("resolves an explicit Store root and omits the optional limit by default", async () => {
  let request: unknown;
  let rootPath = "";
  const result = await invoke(
    ["--store-root", "query-store", "query", "请求", "--mode", "keyword"],
    {
      async query(root, received) {
        rootPath = root.rootPath;
        request = received;
        return { mode: "keyword", results: [] };
      },
    },
  );
  expect(rootPath).toMatch(/query-store$/);
  expect(request).toEqual({ text: "请求" });
  expect(result.exitCode).toBe(0);
});

test("a default fused request reports the Backend's actual partial vector ranking", async () => {
  let calls = 0;
  let received: unknown;
  const semantic = {
    mode: "semantic" as const,
    profileId: "p".repeat(64),
    coverage: "partial" as const,
    ranking: "vector" as const,
    indexedPracticeCount: 2,
    totalPracticeCount: 3,
    operationId: "0f8fad5b-d9cb-469f-a165-70867728950e",
    results: [],
  };
  const result = await invoke(
    ["query", "How do I verify a release?", "--top-k", "7"],
    {
      async query() {
        throw new Error("keyword path should not run");
      },
    },
    async () =>
      ({
        query: async (root, request) => {
          calls++;
          received = { root: root.rootPath, request };
          return semantic;
        },
      }) as Pick<BackendClient, "query">,
  );
  expect(calls).toBe(1);
  expect(received).toEqual({
    root: "unused-default",
    request: {
      text: "How do I verify a release?",
      limit: 7,
      mode: "semantic",
      retrievalMethod: "multi-view-vector",
      ranking: "rrf60",
      maxWaitMs: 3_000,
      minCoveragePercent: 0,
      projectContext: {
        cacheRoot: expect.any(String),
        startDirectory: process.cwd(),
      },
    },
  });
  expect(result.response.data).toEqual({
    ...semantic,
    retrievalMethod: "multi-view-vector",
    empty: {
      reason: "empty",
      nextAction: "finish-lookup",
      message: expect.stringContaining("coverage: partial"),
    },
  });
  expect(validateJsonSchema(result.response.data, result.definition.resultSchema)).toEqual([]);
  expect(
    validateJsonSchema(
      { ...result.response.data, ranking: "rrf60" },
      result.definition.resultSchema,
    ),
  ).not.toEqual([]);
});

test("passes a one-invocation debug override with the CLI trace to the semantic client", async () => {
  const calls: Array<{ traceId: unknown; debug: unknown }> = [];
  const result = await invoke(
    ["--debug", "query", "trace the backend request"],
    {
      async query() {
        throw new Error("keyword path should not run");
      },
    },
    async (traceId, debug) => {
      calls.push({ traceId, debug });
      return {
        query: async () => ({
          mode: "semantic" as const,
          ranking: "rrf60" as const,
          profileId: "p".repeat(64),
          coverage: "complete" as const,
          results: [],
        }),
      };
    },
  );
  expect(result.exitCode).toBe(0);
  expect(calls).toEqual([{ traceId: result.response.diagnostics.traceId, debug: true }]);
});

test("returns preparing as a successful exit-1 result", async () => {
  const preparation = {
    state: "preparing" as const,
    preparationId: "1f8fad5b-d9cb-469f-a165-70867728950e",
    message: "The local model is preparing in the background.",
  };
  const result = await invoke(
    ["query", "How do I verify a release?"],
    {
      async query() {
        throw new Error("keyword path should not run");
      },
    },
    async () => ({ query: async () => preparation }),
  );
  expect(result.exitCode).toBe(1);
  expect(result.response).toMatchObject({ ok: true, data: preparation });
  expect(result.response.data).not.toHaveProperty("empty");
  expect(result.response.data).not.toHaveProperty("ranking");
  expect(validateJsonSchema(result.response.data, result.definition.resultSchema)).toEqual([]);
});

test("surfaces a terminal embedding failure instead of an indexing result", async () => {
  const resource = {
    kind: "native",
    file: "native/darwin-arm64/lore-model",
    check: "missing",
  } as const;
  const result = await invoke(
    ["query", "How do I verify a release?"],
    {
      async query() {
        throw new Error("keyword path should not run");
      },
    },
    async () =>
      ({
        async query() {
          throw new EmbeddingError("embedding.native-resource-invalid", undefined, resource);
        },
      }) as Pick<BackendClient, "query">,
  );
  expect(result.exitCode).toBe(2);
  expect(result.response).toMatchObject({
    command: "query",
    ok: false,
    error: { code: "embedding.native-resource-invalid", resource },
  });
  expect(JSON.stringify(result.response)).not.toContain("indexing");
  expect(JSON.stringify(result.response)).not.toContain("Retry shortly");
  expect(result.response).not.toHaveProperty("data");
});

test("prints the embedding input token count and limit without the query text", async () => {
  const privateInput = "private embedding query";
  const code = "embedding.input-too-long";
  const message = "The embedding input has 4097 tokens; the runtime limit is 4096 tokens.";
  const result = await invoke(
    ["query", privateInput],
    {
      async query() {
        throw new Error("keyword path should not run");
      },
    },
    async () => ({
      async query() {
        const error = new EmbeddingError(code);
        error.message = message;
        throw error;
      },
    }),
  );
  expect(result.exitCode).toBe(2);
  expect(result.response).toMatchObject({ ok: false, error: { code, message } });
  expect(JSON.stringify(result.response)).not.toContain(privateInput);
});

test("requires complete coverage without cancelling the accepted semantic operation", async () => {
  let received: unknown;
  const result = await invoke(
    ["query", "How do I verify a release?", "--require-complete"],
    {
      async query() {
        throw new Error("keyword path should not run");
      },
    },
    async () =>
      ({
        async query(_root, request) {
          received = request;
          return {
            state: "indexing" as const,
            operationId: "0f8fad5b-d9cb-469f-a165-70867728950e",
            indexedPracticeCount: 50,
            totalPracticeCount: 100,
          };
        },
      }) as Pick<BackendClient, "query">,
  );
  expect(received).toMatchObject({
    minCoveragePercent: 100,
    projectContext: { cacheRoot: expect.any(String), startDirectory: process.cwd() },
  });
  expect(result.exitCode).toBe(1);
  expect(result.response.data).toMatchObject({
    state: "indexing",
    retrievalMethod: "multi-view-vector",
    indexedPracticeCount: 50,
    totalPracticeCount: 100,
  });
  expect(result.response.data).not.toHaveProperty("ranking");
  expect(validateJsonSchema(result.response.data, result.definition.resultSchema)).toEqual([]);
});

test.each(["hybrid", "multi-view", "simple", ""])(
  "rejects invalid mode %s before creating the Backend client",
  async (mode) => {
    let created = false;
    const result = await invoke(
      ["query", "text", "--mode", mode],
      {
        async query() {
          return queryResult;
        },
      },
      async () => {
        created = true;
        throw new Error("must not connect");
      },
    );
    expect(created).toBe(false);
    expect(result.exitCode).toBe(2);
    expect(result.response.error.code).toBe("usage.invalid");
  },
);

test("delegates query-domain validation to Engine before Store I/O", async () => {
  let reads = 0;
  const result = await invoke(
    ["query", "   ", "--mode", "keyword"],
    createQueryService({
      store: {
        async readSnapshotIdentity() {
          reads++;
          return {
            rootBinding: "unused",
            generation: 0,
            effectiveRevision: 0,
            manifestDigest: "unused",
          };
        },
        async readEffectivePracticeSnapshot() {
          return {
            identity: {
              rootBinding: "unused",
              generation: 0,
              effectiveRevision: 0,
              manifestDigest: "unused",
            },
            practices: [],
          };
        },
        async readEffectivePracticeChanges() {
          return undefined;
        },
        async readEffectivePracticesAtSnapshot() {
          return [];
        },
      },
    }),
  );
  expect(reads).toBe(0);
  expect(result.exitCode).toBe(2);
  expect(result.response.error.code).toBe("usage.invalid");
});

test.each(["1.5", "+2", "2x", ""])(
  'rejects non-decimal --top-k "%s" before QueryService',
  async (topK) => {
    let calls = 0;
    const result = await invoke(["query", "text", "--mode", "keyword", "--top-k", topK], {
      async query() {
        calls++;
        return queryResult;
      },
    });
    expect(calls).toBe(0);
    expect(result.exitCode).toBe(2);
    expect(result.response.error).toEqual({
      code: "usage.invalid",
      message: "--top-k must be a non-negative integer.",
    });
  },
);

test("maps Engine query validation and retrieval failures to public CLI codes", async () => {
  for (const [error, code] of [
    [new InvalidQueryRequestError(), "usage.invalid"],
    [new KeywordIndexUnavailableError(), "query.unavailable"],
    [new KeywordIndexError(), "query.failed"],
    [new StoreBusyError("internal-path"), "store.busy"],
    [new StoreRecoveryRequiredError("internal-path"), "store.recovery-required"],
  ] as const) {
    // eslint-disable-next-line no-await-in-loop -- each case must exercise its own mapped error
    const result = await invoke(["query", "text", "--mode", "keyword"], {
      async query() {
        throw error;
      },
    });
    expect(result.exitCode).toBe(2);
    expect(result.response.error.code).toBe(code);
    expect(JSON.stringify(result.response)).not.toContain("internal-path");
  }
});

test.each(["query.unavailable", "query.failed"] as const)(
  "%s offers an explicit vector query when fused keyword retrieval fails",
  async (code) => {
    const result = await invoke(
      ["query", "release process"],
      {
        async query() {
          throw new Error("must not fall back to keyword");
        },
      },
      async () => ({
        async query() {
          throw new BackendRemoteError(code);
        },
      }),
    );
    expect(result.exitCode).toBe(2);
    expect(result.response.error).toMatchObject({
      code,
      message: expect.stringContaining("--mode multi-view-vector"),
    });
    expect(result.response).not.toHaveProperty("data");
  },
);

test("maps undeclared query failures without exposing details", async () => {
  const result = await invoke(["query", "text", "--mode", "keyword"], {
    async query() {
      throw new CliError("undeclared.error", "internal-path");
    },
  });
  expect(result.exitCode).toBe(2);
  expect(result.response.error.code).toBe("runtime.unexpected");
  expect(JSON.stringify(result.response)).not.toContain("internal-path");
});

test("publishes query arguments, schema, error allowlist, and exit codes through discovery", () => {
  const definition = createQueryCommand({
    queryService: {
      async query() {
        return { mode: "keyword", results: [] };
      },
    },
    createClient: async () =>
      ({
        query: async () => ({
          mode: "semantic",
          ranking: "rrf60",
          profileId: "p".repeat(64),
          coverage: "complete",
          results: [],
        }),
      }) as Pick<BackendClient, "query">,
    storageRoot: { rootPath: "unused-default" },
  });
  const description = describeCommand("query", [definition]);
  expect(description).toMatchObject({
    name: "query",
    usage: "query <text>",
    positionals: [{ name: "text", required: true }],
    errorCodes: definition.errorCodes,
    exitCodes: [0, 1, 2],
    resultSchema: definition.resultSchema,
  });
  expect(
    (description as { options: readonly { name: string }[] }).options.some(
      (option) => option.name === "--top-k <n>",
    ),
  ).toBe(true);
  expect(
    (
      description as {
        options: readonly { name: string; defaultValue?: string; values?: string[] }[];
      }
    ).options,
  ).toContainEqual(
    expect.objectContaining({
      name: "--mode <mode>",
      defaultValue: "semantic",
      values: ["semantic", "keyword", "single-vector", "multi-view-vector"],
    }),
  );
});

test("ordinary and semantic modes select the ranking for the current configured method", async () => {
  let retrievalMethod: "single-vector" | "multi-view-vector" = "multi-view-vector";
  const requests: unknown[] = [];
  const definition = createQueryCommand({
    storageRoot: { rootPath: "/isolated" },
    queryService: {
      query: async () => {
        throw new Error("semantic must not use keyword");
      },
    },
    loadSemanticSettings: async () => ({ retrievalMethod }),
    createClient: async () => ({
      query: async (_root, request) => {
        requests.push(request);
        return {
          mode: "semantic",
          profileId: "p".repeat(64),
          coverage: "complete",
          ranking: retrievalMethod === "multi-view-vector" ? "rrf60" : "vector",
          results: [],
        };
      },
    }),
  });
  const registry = snapshotCommandDefinitions([definition]);
  let output = "";
  const stdout = {
    write(value: string) {
      output += value;
    },
  };
  expect(await run(["query", "first"], { registry, stdout })).toBe(0);
  const fused = JSON.parse(output).data;
  expect(fused.ranking).toBe("rrf60");
  expect(validateJsonSchema(fused, definition.resultSchema)).toEqual([]);
  delete fused.ranking;
  expect(validateJsonSchema(fused, definition.resultSchema)).not.toEqual([]);
  output = "";
  expect(
    await runCli(["query", "first", "--mode", "semantic", "--verbose"], { registry, stdout }),
  ).toBe(0);
  expect(output).toContain("ranking: rrf60");
  output = "";
  retrievalMethod = "single-vector";
  expect(await run(["query", "second"], { registry, stdout })).toBe(0);
  const single = JSON.parse(output).data;
  expect(single.ranking).toBe("vector");
  expect(validateJsonSchema(single, definition.resultSchema)).toEqual([]);
  expect(requests).toMatchObject([
    {
      retrievalMethod: "multi-view-vector",
      ranking: "rrf60",
      maxWaitMs: 3000,
      minCoveragePercent: 0,
    },
    { retrievalMethod: "multi-view-vector", ranking: "rrf60" },
    { retrievalMethod: "single-vector", ranking: "vector", maxWaitMs: 3000, minCoveragePercent: 0 },
  ]);
});

test("invalid semantic methods fail before Backend connection but keyword ignores them", async () => {
  let settingsCalls = 0;
  const loadSemanticSettings = async (): Promise<never> => {
    settingsCalls += 1;
    throw new CliError("query.config-invalid", "Fix query.retrievalMethod.");
  };
  const createClient = async (): Promise<never> => {
    throw new Error("must not connect");
  };
  const semantic = await invoke(
    ["query", "valid text"],
    { query: async () => queryResult },
    createClient,
    loadSemanticSettings,
  );
  expect(semantic.response.error.code).toBe("query.config-invalid");
  expect(settingsCalls).toBe(1);
  const keyword = await invoke(
    ["query", "valid text", "--mode", "keyword"],
    { query: async () => queryResult },
    createClient,
    loadSemanticSettings,
  );
  expect(keyword.exitCode).toBe(0);
  expect(settingsCalls).toBe(1);
});

test("query input validation retains priority over semantic configuration", async () => {
  const result = await invoke(
    ["query", "valid text", "--top-k", "invalid"],
    { query: async () => queryResult },
    async () => {
      throw new Error("invalid input must not connect");
    },
    async () => {
      throw new Error("invalid input must not read method settings");
    },
  );
  expect(result.exitCode).toBe(2);
  expect(result.response.error.code).toBe("usage.invalid");
});

test.each(["single-vector", "multi-view-vector"] as const)(
  "--mode %s overrides invalid method settings only for this invocation",
  async (mode) => {
    const loadSemanticSettings = async (): Promise<never> => {
      throw new CliError("query.config-invalid", "Fix query.retrievalMethod.");
    };
    const requests: unknown[] = [];
    const createClient: QueryCommandServices["createClient"] = async () => ({
      query: async (_root, request) => {
        requests.push(request);
        return {
          mode: "semantic",
          profileId: "p".repeat(64),
          coverage: "complete",
          ranking: "vector",
          results: [],
        };
      },
    });
    const temporary = await invoke(
      ["query", "valid text", "--mode", mode],
      { query: async () => queryResult },
      createClient,
      loadSemanticSettings,
    );
    expect(temporary.exitCode).toBe(0);
    expect(requests).toMatchObject([
      { mode: "semantic", retrievalMethod: mode, ranking: "vector" },
    ]);
    expect(temporary.response.data).toMatchObject({
      mode: "semantic",
      retrievalMethod: mode,
      ranking: "vector",
    });

    const ordinary = await invoke(
      ["query", "valid text"],
      { query: async () => queryResult },
      createClient,
      loadSemanticSettings,
    );
    expect(ordinary.exitCode).toBe(2);
    expect(ordinary.response.error.code).toBe("query.config-invalid");
    expect(requests).toHaveLength(1);
  },
);

test("experimental mode retains query input validation before settings and Backend failures", async () => {
  const result = await invoke(
    ["query", "valid text", "--mode", "multi-view-vector", "--top-k", "invalid"],
    { query: async () => queryResult },
    async () => {
      throw new Error("invalid input must not connect");
    },
    async () => {
      throw new Error("invalid input must not read method settings");
    },
  );
  expect(result.exitCode).toBe(2);
  expect(result.response.error.code).toBe("usage.invalid");
});

test("successful keyword empty output explains the same data in text, verbose and JSON", async () => {
  let queryCalls = 0;
  const definition = createQueryCommand({
    queryService: {
      async query() {
        queryCalls += 1;
        return { mode: "keyword", results: [] };
      },
    },
    createClient: async () => {
      throw new Error("empty keyword results must not start semantic retrieval");
    },
    storageRoot: { rootPath: "isolated" },
  });
  const registry = snapshotCommandDefinitions([definition]);
  let jsonData: unknown;
  await Promise.all(
    [[], ["--verbose"], ["--json"], ["--json", "--verbose"]].map(async (flags) => {
      const stdout = {
        value: "",
        write(text: string) {
          this.value += text;
        },
      };
      const stderr = {
        value: "",
        write(text: string) {
          this.value += text;
        },
      };
      const exit = await runCli(["query", "auth", "--mode", "keyword", ...flags], {
        registry,
        stdout,
        stderr,
      });
      expect(exit).toBe(0);
      expect(stderr.value).toBe("");
      if (flags.includes("--json")) {
        const data = JSON.parse(stdout.value).data;
        expect(data).toEqual({
          mode: "keyword",
          results: [],
          empty: {
            reason: "empty",
            nextAction: "finish-lookup",
            message: expect.stringContaining("decision, constraints, and technology context"),
          },
        });
        expect(validateJsonSchema(data, definition.resultSchema)).toEqual([]);
        if (jsonData === undefined) jsonData = data;
        else expect(data).toEqual(jsonData);
      } else {
        expect(stdout.value).toStartWith("Query completed successfully but returned no Practices");
        expect(stdout.value).toContain("mode: keyword");
        expect(stdout.value).toContain("results: []");
        expect(stdout.value).toContain("Next: proceed with the current decision");
      }
    }),
  );
  expect(queryCalls).toBe(4);
});

test("semantic empty results retain corpus proof and degraded context without leaking internal fields", async () => {
  let calls = 0;
  const context = {
    state: "degraded" as const,
    warnings: [{ code: "practice.invalid" as const, layerDepth: 1, practiceId: "sample.bad" }],
  };
  const result = await invoke(
    ["query", "deployment decision"],
    {
      async query() {
        throw new Error("semantic result must not fall back to keyword");
      },
    },
    async () => ({
      async query() {
        calls += 1;
        return {
          mode: "semantic",
          profileId: "a".repeat(64),
          coverage: "complete",
          ranking: "rrf60",
          results: [],
          emptyReason: "corpus-empty",
          context,
        };
      },
    }),
  );
  expect(result.response.data).toMatchObject({
    mode: "semantic",
    coverage: "complete",
    ranking: "rrf60",
    results: [],
    context,
    empty: { reason: "corpus-empty", nextAction: "finish-lookup" },
  });
  expect(result.response.data.empty.message).toContain("no retrievable Practices");
  expect(result.response.data.empty.message).toContain("see context warnings");
  expect(result.response.data).not.toHaveProperty("emptyReason");
  expect(validateJsonSchema(result.response.data, result.definition.resultSchema)).toEqual([]);
  expect(calls).toBe(1);
});

test("query.textFormat controls semantic and keyword text views while --verbose overrides and --json stays complete", async () => {
  let textFormat: QueryTextFormat = "summary";
  const baseHit = queryResult.results[0]!;
  const semanticHits = [
    { ...baseHit, techStack: [...baseHit.techStack] },
    {
      ...baseHit,
      techStack: [...baseHit.techStack],
      practiceId: "sample.critical-auth",
      severity: "critical" as const,
    },
  ];
  const semanticResult = {
    mode: "semantic" as const,
    ranking: "rrf60" as const,
    profileId: "p".repeat(64),
    coverage: "complete" as const,
    results: semanticHits,
  };
  const definition = createQueryCommand({
    storageRoot: { rootPath: "isolated" },
    queryService: {
      async query() {
        return { mode: "keyword", results: semanticHits };
      },
    },
    createClient: async () => ({
      query: async () => semanticResult,
    }),
    loadSettings: async () => ({ ...DEFAULT_QUERY_SETTINGS, textFormat }),
    loadTextSettings: async () => ({ textFormat }),
    loadSemanticSettings: async () => DEFAULT_SEMANTIC_RETRIEVAL_SETTINGS,
  });
  const registry = snapshotCommandDefinitions([definition]);
  const runText = async (args: readonly string[]) => {
    const stdout = {
      value: "",
      write(message: string) {
        this.value += message;
      },
    };
    const exitCode = await runCli([...args], { registry, stdout });
    expect(exitCode).toBe(0);
    return stdout.value;
  };
  const modes = [
    ["query", "React auth"],
    ["query", "React auth", "--mode", "keyword"],
  ] as const;

  textFormat = "id-only";
  await Promise.all(
    modes.map(async (args) => {
      const [output, verboseOutput, jsonOutput] = await Promise.all([
        runText(args),
        runText([...args, "--verbose"]),
        runText([...args, "--json"]),
      ]);
      expect(output).toContain("practiceId: sample.react-auth");
      expect(output).toContain("practiceId: sample.critical-auth");
      expect(output).toContain("severity: critical");
      expect(output).not.toContain("appliesWhen:");
      expect(output).not.toContain("title:");
      expect(output).not.toContain("stage:");
      expect(output).not.toContain("techStack:");
      expect(output).not.toContain("severity: warn");

      expect(verboseOutput).toContain("title: Use the existing authentication service");
      expect(verboseOutput).toContain("appliesWhen: adding authentication to a React page");
      expect(verboseOutput).toContain("contentDigest: " + "a".repeat(64));

      const parsed = JSON.parse(jsonOutput);
      expect(parsed.data.results).toEqual(semanticHits);
    }),
  );

  textFormat = "full";
  await Promise.all(
    modes.map(async (args) => {
      const fullOutput = await runText(args);
      expect(fullOutput).toContain("title: Use the existing authentication service");
      expect(fullOutput).toContain("stage: implementation");
      expect(fullOutput).toContain("techStack:");
      expect(fullOutput).toContain("appliesWhen: adding authentication to a React page");
      expect(fullOutput).toContain("contentDigest: " + "a".repeat(64));
      expect(fullOutput).toContain("severity: warn");
    }),
  );
});

test("invalid query.textFormat fails before Backend or keyword execution without preempting usage.invalid", async () => {
  let backendCalls = 0;
  let keywordCalls = 0;
  const definition = createQueryCommand({
    storageRoot: { rootPath: "isolated" },
    queryService: {
      async query() {
        keywordCalls += 1;
        return queryResult;
      },
    },
    createClient: async () => {
      backendCalls += 1;
      throw new Error("must not connect to Backend");
    },
    loadSettings: async () => {
      throw new CliError("query.config-invalid", "Invalid query.textFormat.");
    },
    loadTextSettings: async () => {
      throw new CliError("query.config-invalid", "Invalid query.textFormat.");
    },
    loadSemanticSettings: async () => DEFAULT_SEMANTIC_RETRIEVAL_SETTINGS,
  });
  const registry = snapshotCommandDefinitions([definition]);

  await Promise.all(
    [
      ["query", "valid text"],
      ["query", "valid text", "--mode", "keyword"],
      ["query", "valid text", "--mode", "multi-view-vector"],
    ].map(async (args) => {
      const stdout = {
        value: "",
        write(message: string) {
          this.value += message;
        },
      };
      expect(await run(args, { registry, stdout })).toBe(2);
      expect(JSON.parse(stdout.value)).toMatchObject({
        ok: false,
        error: { code: "query.config-invalid" },
      });
    }),
  );
  expect(backendCalls).toBe(0);
  expect(keywordCalls).toBe(0);

  const invalidUsageStdout = {
    value: "",
    write(message: string) {
      this.value += message;
    },
  };
  expect(
    await run(["query", "valid text", "--top-k", "invalid"], {
      registry,
      stdout: invalidUsageStdout,
    }),
  ).toBe(2);
  expect(JSON.parse(invalidUsageStdout.value)).toMatchObject({
    ok: false,
    error: { code: "usage.invalid" },
  });
});

test("keyword mode honors query.textFormat while ignoring invalid semantic-only settings", async () => {
  const stdout = {
    value: "",
    write(message: string) {
      this.value += message;
    },
  };
  const readConfig = async () => ({
    query: {
      textFormat: "id-only",
      maxWaitMs: -1,
      minCoveragePercent: 200,
      retrievalMethod: "invalid",
    },
  });
  const definition = createQueryCommand({
    storageRoot: { rootPath: "isolated" },
    queryService: {
      async query() {
        return queryResult;
      },
    },
    createClient: async () => {
      throw new Error("keyword query must stay offline");
    },
    loadSettings: () => loadQuerySettings({}, readConfig),
    loadTextSettings: () => loadQueryTextSettings({}, readConfig),
    loadSemanticSettings: () => loadSemanticRetrievalSettings({}, readConfig),
  });
  expect(
    await runCli(["query", "React auth", "--mode", "keyword"], {
      registry: snapshotCommandDefinitions([definition]),
      stdout,
    }),
  ).toBe(0);
  expect(stdout.value).toContain("mode: keyword");
  expect(stdout.value).toContain("practiceId: sample.react-auth");
  expect(stdout.value).not.toContain("appliesWhen:");
});
