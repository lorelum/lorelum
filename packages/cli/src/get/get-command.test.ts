import { expect, test } from "bun:test";
import { resolve } from "node:path";

import {
  StoreBusyError,
  StoreRecoveryRequiredError,
  type EffectivePractice,
  type ProjectContextSnapshot,
} from "@lorelum/engine";

import { run as runCli } from "../main.js";
import {
  validateJsonSchema,
  validateProtocolSchema,
} from "../output/protocol-schema.test-helper.js";
import { protocolResponseSchema } from "../output/protocol.js";
import { describeCommand, snapshotCommandDefinitions } from "../registry.js";
import { CliError } from "../runtime/errors.js";
import { createGetCommand, type GetCommandServices } from "./get-command.js";

const run = (arguments_: readonly string[], options?: Parameters<typeof runCli>[1]) =>
  runCli(["--json", ...arguments_], options);

const practice = {
  id: "sample.exact-id",
  title: "Read this Practice",
  stage: "testing",
  tech_stack: ["typescript", "bun"],
  applies_when: "when verifying a requested outcome",
  severity: "warn" as const,
  body: "## Guidance\n\nKeep the full body.\n\n```ts\nassert(outcome);\n```\n",
  anti_patterns: [],
};
const canonicalContent = JSON.stringify(practice);
const contentDigest = new Bun.CryptoHasher("sha256").update(canonicalContent).digest("hex");
const effective: EffectivePractice = {
  practiceId: practice.id,
  practice,
  canonicalContent,
  contentDigest,
  sources: [
    {
      packName: "sample",
      practiceId: practice.id,
      contentDigest,
      sourcePath: "practices/exact.md",
      canonicalPractice: { practice, canonicalContent, contentDigest },
    },
  ],
};

const located = {
  effectivePractice: effective,
  sources: [
    {
      packName: "sample",
      sourcePath: "practices/exact.md",
      packRoot: "/verified-store/packs/p-sample/example",
    },
  ],
};

async function invoke(args: readonly string[], store: GetCommandServices["store"]) {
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
  const definition = createGetCommand({ store, storageRoot: { rootPath: "unused-default" } });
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

test("returns the verified snapshot once with complete content and compact provenance", async () => {
  let reads = 0;
  const result = await invoke(["get", practice.id], {
    async getEffectivePracticeWithPackRoots(root, id) {
      reads++;
      expect(root.rootPath).toBe("unused-default");
      expect(id).toBe(practice.id);
      return located;
    },
  });
  expect(reads).toBe(1);
  expect(result.exitCode).toBe(0);
  expect(result.response.data).toEqual({
    practice,
    contentDigest,
    sources: [
      {
        packName: "sample",
        sourcePath: "practices/exact.md",
        packRoot: "/verified-store/packs/p-sample/example",
      },
    ],
  });
  expect(validateJsonSchema(result.response.data, result.definition.resultSchema)).toEqual([]);
});

test("default get text preserves source root while verbose restores all canonical fields", async () => {
  const stdout = {
    value: "",
    write(message: string) {
      this.value += message;
    },
  };
  const definition = createGetCommand({
    store: {
      async getEffectivePracticeWithPackRoots() {
        return located;
      },
    },
    storageRoot: { rootPath: "isolated" },
  });
  const registry = snapshotCommandDefinitions([definition]);
  expect(await runCli(["get", practice.id], { registry, stdout })).toBe(0);
  expect(stdout.value).toContain("Keep the full body.");
  expect(stdout.value).toContain("packRoot: /verified-store/packs/p-sample/example");
  expect(stdout.value).not.toContain("contentDigest:");
  expect(stdout.value).not.toContain("stage:");

  stdout.value = "";
  expect(await runCli(["get", practice.id, "--verbose"], { registry, stdout })).toBe(0);
  expect(stdout.value).toContain("contentDigest: " + contentDigest);
  expect(stdout.value).toContain("stage: testing");

  stdout.value = "";
  expect(await runCli(["get", practice.id, "--verbose", "--json"], { registry, stdout })).toBe(0);
  expect(JSON.parse(stdout.value).data).toEqual({
    practice,
    contentDigest,
    sources: located.sources,
  });
});

test("records successful reads from structured results without changing the get output", async () => {
  const recorded: unknown[] = [];
  const definition = createGetCommand({
    store: {
      async getEffectivePracticeWithPackRoots() {
        return located;
      },
    },
    storageRoot: { rootPath: "unused-default" },
    practiceHints: {
      async recordSuccessfulGet(cwd, hint) {
        recorded.push({ cwd, hint });
      },
    },
  });
  const stdout = {
    value: "",
    write(message: string) {
      this.value += message;
    },
  };
  const exitCode = await run(["get", practice.id], {
    registry: snapshotCommandDefinitions([definition]),
    stdout,
    stderr: { write() {} },
  });
  expect(exitCode).toBe(0);
  expect(recorded).toEqual([
    {
      cwd: process.cwd(),
      hint: {
        id: practice.id,
        digest: contentDigest,
        title: practice.title,
        appliesWhen: practice.applies_when,
      },
    },
  ]);
  expect(JSON.parse(stdout.value)).toMatchObject({
    command: "get",
    ok: true,
    protocolVersion: 2,
    data: {
      practice,
      contentDigest,
      sources: [
        {
          packName: "sample",
          sourcePath: "practices/exact.md",
          packRoot: "/verified-store/packs/p-sample/example",
        },
      ],
    },
  });
  expect(stdout.value).toContain("Keep the full body.");
});

test("candidate report failure never changes the successful get result", async () => {
  const definition = createGetCommand({
    store: {
      async getEffectivePracticeWithPackRoots() {
        return located;
      },
    },
    storageRoot: { rootPath: "unused-default" },
    practiceHints: {
      async recordSuccessfulGet() {
        throw new Error("optional Backend unavailable");
      },
    },
  });
  const stdout = {
    value: "",
    write(message: string) {
      this.value += message;
    },
  };
  expect(
    await run(["get", practice.id], {
      registry: snapshotCommandDefinitions([definition]),
      stdout,
      stderr: { write() {} },
    }),
  ).toBe(0);
  expect(stdout.value).toContain("Keep the full body.");
});

test("candidate report failure never changes human-readable get output", async () => {
  async function read(practiceHints?: GetCommandServices["practiceHints"]): Promise<string> {
    const stdout = {
      value: "",
      write(message: string) {
        this.value += message;
      },
    };
    const definition = createGetCommand({
      store: {
        async getEffectivePracticeWithPackRoots() {
          return located;
        },
      },
      storageRoot: { rootPath: "unused-default" },
      ...(practiceHints === undefined ? {} : { practiceHints }),
    });
    expect(
      await runCli(["get", practice.id], {
        registry: snapshotCommandDefinitions([definition]),
        stdout,
        stderr: { write() {} },
      }),
    ).toBe(0);
    return stdout.value;
  }

  const baseline = await read();
  const unavailable = await read({
    async recordSuccessfulGet() {
      throw new Error("optional Backend unavailable");
    },
  });
  expect(unavailable).toBe(baseline);
  expect(unavailable).toContain("Keep the full body.");
});

test("does not record a project read that fails while resolving its Store source", async () => {
  let records = 0;
  const definition = createGetCommand({
    store: {
      async getEffectivePracticeWithPackRoots() {
        return located;
      },
    },
    storageRoot: { rootPath: "unused-default" },
    resolveProjectContext: async () =>
      ({
        kind: "project",
        projectRootId: "test-project",
        projectRootPath: "/test-project",
        layers: [],
        effectiveConfig: { base: "user", packs: {} },
        practices: [effective],
        contextDigest: "test-context",
        indexCorpusDigest: "test-index",
        state: "ready",
        warnings: [],
        sources: [
          {
            scope: "store",
            status: "active",
            practiceId: practice.id,
            packName: "sample",
            sourcePath: "different-source.md",
          },
        ],
      }) satisfies ProjectContextSnapshot,
    practiceHints: {
      async recordSuccessfulGet() {
        records++;
      },
    },
  });
  const stdout = {
    value: "",
    write(message: string) {
      this.value += message;
    },
  };
  expect(
    await run(["get", practice.id], {
      registry: snapshotCommandDefinitions([definition]),
      stdout,
      stderr: { write() {} },
    }),
  ).toBe(2);
  expect(JSON.parse(stdout.value).error.code).toBe("store.recovery-required");
  expect(records).toBe(0);
});

test.each([
  { args: ["--store-root", "relative-store", "get", practice.id] },
  { args: ["get", practice.id, "--store-root=relative-store"] },
])("resolves explicit Store root for %j", async ({ args }) => {
  const result = await invoke(args, {
    async getEffectivePracticeWithPackRoots(root) {
      expect(root.rootPath).toBe(resolve("relative-store"));
      return located;
    },
  });
  expect(result.exitCode).toBe(0);
});

test.each(
  [
    ["get"],
    ["get", ""],
    ["get", "sample"],
    ["get", "Sample.id"],
    ["get", "sample..id"],
    ["get", "../sample.id"],
    ["get", " sample.id"],
    ["get", "sample.id", "extra"],
    ["get", practice.id, "--store-root="],
  ].map((args) => ({ args })),
)("rejects invalid input before opening a Store: %j", async ({ args }) => {
  let opens = 0;
  const result = await invoke(args, {
    async getEffectivePracticeWithPackRoots() {
      opens++;
      throw new Error("must not open");
    },
  });
  expect(opens).toBe(0);
  expect(result.exitCode).toBe(2);
  expect(result.response.error).toEqual({
    code: "usage.invalid",
    message: expect.stringMatching(/Practice ID|required argument|Too many arguments|store-root/),
  });
});

test("does not match ID prefixes or titles", async () => {
  const result = await invoke(["get", "sample.exact"], {
    async getEffectivePracticeWithPackRoots() {
      return undefined;
    },
  });
  expect(result.exitCode).toBe(2);
  expect(result.response.error.code).toBe("practice.not-found");
});

test.each([
  [new StoreBusyError("internal-path"), "store.busy"],
  [new StoreRecoveryRequiredError("internal-path"), "store.recovery-required"],
  [new Error("internal-path"), "runtime.unexpected"],
  [new CliError("undeclared.error", "internal-path"), "runtime.unexpected"],
] as const)("maps Store errors without exposing details: %s", async (error, code) => {
  const result = await invoke(["get", practice.id], {
    async getEffectivePracticeWithPackRoots() {
      throw error;
    },
  });
  expect(result.exitCode).toBe(2);
  expect(result.response.error.code).toBe(code);
  expect(JSON.stringify(result.response)).not.toContain("internal-path");
});

test("publishes get arguments, schema, error allowlist, and exit codes through discovery", () => {
  const definition = createGetCommand({
    store: { getEffectivePracticeWithPackRoots: async () => undefined },
    storageRoot: { rootPath: "unused-default" },
  });
  expect(describeCommand("get")).toMatchObject({
    name: "get",
    usage: "get <practice-id>",
    positionals: [{ name: "practice-id", required: true }],
    errorCodes: definition.errorCodes,
    exitCodes: [0, 2],
    resultSchema: definition.resultSchema,
  });
});

test("exposes optional practice.triggers in get --json when declared and omits it when absent", async () => {
  const triggeredPractice = {
    ...practice,
    triggers: {
      delivery: "inject" as const,
      events: ["before_commit"] as const,
      paths: ["migrations/**"] as const,
    },
  };
  const triggeredEffective = {
    ...effective,
    practice: triggeredPractice,
  };
  const withTriggers = await invoke(["get", practice.id, "--json"], {
    async getEffectivePracticeWithPackRoots() {
      return { ...located, effectivePractice: triggeredEffective };
    },
  });
  expect(withTriggers.exitCode).toBe(0);
  expect(withTriggers.response.data.practice.triggers).toEqual({
    delivery: "inject",
    events: ["before_commit"],
    paths: ["migrations/**"],
  });

  const legacy = await invoke(["get", practice.id, "--json"], {
    async getEffectivePracticeWithPackRoots() {
      return located;
    },
  });
  expect(legacy.exitCode).toBe(0);
  expect(legacy.response.data.practice).not.toHaveProperty("triggers");
});
