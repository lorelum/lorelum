import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolResultEvent } from "@oh-my-pi/pi-coding-agent";
import { dismissReminder } from "../../../../packages/cli/src/reminder/store";
import practiceTodo from "./practice-todo";

const temporaryRoots: string[] = [];
afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function harness(readOnlySession?: string, persistent = true) {
  type Result = { content: { text?: string }[] } | undefined;
  type ResultHandler = (event: ToolResultEvent, ctx: ExtensionContext) => Promise<Result>;
  type RestoreHandler = (event: unknown, ctx: ExtensionContext) => Promise<void>;
  const handlers: ResultHandler[] = [];
  const root = mkdtempSync(join(tmpdir(), "lore-reminders-test-"));
  temporaryRoots.push(root);
  const directoryFor = (owner: string) => join(root, `records-of-${owner}`);
  let sessionId = "test-session";
  type BranchEntry =
    | { type: "custom"; customType: string; data: unknown }
    | {
        type: "message";
        message: {
          role: "toolResult";
          toolName: "bash";
          toolCallId: string;
          isError: boolean;
          content: { type: "text"; text: string }[];
        };
      };
  let branch: BranchEntry[] = [];
  let restore: RestoreHandler;
  const ctx = {
    cwd: process.cwd(),
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => (persistent ? `${sessionId}.jsonl` : undefined),
      getBranch: () => branch,
      ensureOnDisk: async () => {},
    },
  } as unknown as ExtensionContext;
  const onResult = async (event: ToolResultEvent) => {
    for (const handler of handlers) {
      const result = await handler(event, ctx);
      if (result) return result;
    }
  };
  const prepare = practiceTodo(
    {
      on(name: string, handler: ResultHandler | RestoreHandler) {
        if (name === "tool_result") handlers.push(handler as ResultHandler);
        if (name === "session_tree") restore = handler as RestoreHandler;
      },
      appendEntry(customType: string, data: unknown) {
        branch.push({ type: "custom", customType, data });
      },
    } as unknown as ExtensionAPI,
    async ({ request }) => {
      if (request.event !== "reminder-directory" && request.event !== "read-reminder-directory")
        throw new Error("Unexpected bridge request");
      if (request.event === "reminder-directory" && request.sessionId === readOnlySession)
        throw new Error("Cannot prepare this session's directory for writing");
      return {
        code: 0,
        stdout: JSON.stringify({ directory: directoryFor(request.sessionId) }),
      };
    },
  );

  return {
    branch() {
      return [...branch];
    },
    async restore(path: typeof branch, session = "test-session") {
      branch = [...path];
      sessionId = session;
      await restore(undefined, ctx);
    },
    lookup(command: string, id = "bash") {
      return prepare(
        { type: "tool_call", toolName: "bash", toolCallId: id, input: { command } },
        ctx,
      );
    },
    async finishLookup(command: string, response: unknown, isError = false) {
      const capture = / > '([^']+)'$/.exec(command)?.[1];
      if (!capture) throw new Error(`Missing stdout capture in ${command}`);
      writeFileSync(capture, JSON.stringify(response));
      return (
        await onResult({
          type: "tool_result",
          toolName: "bash",
          toolCallId: "bash",
          input: { command },
          content: [],
          details: undefined,
          isError,
        })
      )?.content.map((item) => item.text);
    },
    async cancel(id: string, isError = false, afterCommit?: (record: string) => void) {
      const callId = crypto.randomUUID();
      const command = `lore reminder dismiss ${id}`;
      const prepared = await prepare(
        { type: "tool_call", toolName: "bash", toolCallId: callId, input: { command } },
        ctx,
      );
      const key = /^LORELUM_REMINDER_RECORD=([^ ]+)/.exec(String(prepared?.input?.command))?.[1];
      if (!key) throw new Error("Dismissal was not bound");
      const directory = directoryFor(sessionId);
      if (!isError) {
        expect(dismissReminder(directory, key, { callId, id })).toBe("dismissed");
        afterCommit?.(join(directory, key));
      }
      const content = [
        {
          type: "text" as const,
          text: isError
            ? "Denied"
            : `${JSON.stringify({
                ok: true,
                command: "reminder.dismiss",
                data: { id, state: "dismissed" },
              })}\n\npty requested but unavailable in this environment; ran without a terminal`,
        },
      ];
      await onResult({
        type: "tool_result",
        toolName: "bash",
        toolCallId: callId,
        input: { command },
        content,
        details: undefined,
        isError,
      });
      branch.push({
        type: "message",
        message: { role: "toolResult", toolName: "bash", toolCallId: callId, isError, content },
      });
    },
    async todo(input: Record<string, unknown>, op: string, committed: string[], isError = false) {
      const result = await onResult({
        type: "tool_result",
        toolName: "todo",
        toolCallId: "todo",
        input,
        content: [{ type: "text", text: "Host todo result" }],
        details: {
          op,
          storage: "session",
          phases: [
            { name: "Review", tasks: committed.map((content) => ({ content, status: "pending" })) },
          ],
        },
        isError,
      } satisfies ToolResultEvent);
      return result?.content.at(-1)?.text;
    },
  };
}

test("in-memory sessions register, rebuild and settle without a Lorelum session directory", async () => {
  const host = harness("test-session", false);
  const tasks = ["Design [get: first.practice]", "Review [get: second.practice]"];
  const pending =
    "Pending Lorelum reminders:\nP1: [get: first.practice]\nP2: [get: second.practice]";
  expect(await host.todo({ op: "init" }, "init", tasks)).toBe(pending);
  const common = host.branch();
  const command = (await host.lookup("lore get first.practice --todo P1"))?.input
    ?.command as string;
  const result = {
    command: "get",
    ok: true,
    data: { practice: { id: "first.practice", body: "Read." } },
  };
  expect((await host.finishLookup(command, result))?.at(-1)).toBe("Lorelum reminder P1 completed.");
  await host.restore(host.branch());
  expect(await host.todo({ op: "init" }, "init", ["Continue"])).toBe(
    "Pending Lorelum reminders:\nP2: [get: second.practice]",
  );
  await host.restore(common);
  expect(await host.todo({ op: "init" }, "init", ["Continue"])).toBe(pending);
});

test("a flat init survives replacement even with an empty phased list", async () => {
  const { todo } = harness();
  const task = "Investigate [query: Which layer owns fallback?]";
  await todo({ op: "init", list: [], items: [task] }, "init", [task]);
  expect(await todo({ op: "init", items: ["Continue"] }, "init", ["Continue"])).toBe(
    "Pending Lorelum reminders:\nP1: [query: Which layer owns fallback?]",
  );
});

test("a query marker retains balanced brackets through rebuild and lookup", async () => {
  const host = harness();
  const question = "xs[i] 越界时应怎么报错？";
  await host.todo({ op: "init" }, "init", [`检查边界 [query: ${question}] [get: sample.bounds]`]);
  await host.restore(host.branch());
  expect(await host.todo({ op: "init" }, "init", ["Continue"])).toBe(
    `Pending Lorelum reminders:\nP1: [query: ${question}]\nP2: [get: sample.bounds]`,
  );
  const prepared = await host.lookup(`lore query "${question}" --todo P1`);
  const result = await host.finishLookup(String(prepared?.input?.command), {
    command: "query",
    ok: true,
    data: { results: [], empty: { nextAction: "finish-lookup" } },
  });
  expect(result?.at(-1)).toBe("Lorelum reminder P1 completed.");
});

test("append registers only the items the host appended, not the unused list", async () => {
  const { todo } = harness();
  const old = "Existing [query: Old question?]";
  const added = "Verify [query: Which probe proves recovery?]";
  expect(
    await todo(
      {
        op: "append",
        phase: "Review",
        items: [added],
        list: [{ phase: "Ignored", items: ["Ignored [query: Never written?]"] }],
      },
      "append",
      [old, added],
    ),
  ).toBe("Pending Lorelum reminders:\nP1: [query: Which probe proves recovery?]");
});

test("the host's resolved operation takes precedence over an omitted input op", async () => {
  const { todo } = harness();
  const task = "Inspect [query: What is the accepted contract?]";
  expect(await todo({ items: [task] }, "init", [task])).toBe(
    "Pending Lorelum reminders:\nP1: [query: What is the accepted contract?]",
  );
});

test("a rebuilt plan retains closure while a later append can register the same question again", async () => {
  const { todo, cancel } = harness();
  const first = "Review [query: Which failure is visible?]";
  const added = "Verify [query: Which failure is visible?]";
  const duplicate = "Document [query: Which failure is visible?]";
  await todo({ op: "init", items: [first] }, "init", [first]);
  await cancel("P1", true);
  expect(await todo({ op: "init", items: [first] }, "init", [first])).toContain("P1: [query:");
  await cancel("P1");
  expect(await todo({ op: "init", items: [first] }, "init", [first])).toBeUndefined();
  expect(await todo({ op: "append", items: [added] }, "append", [first, added])).toBe(
    "Pending Lorelum reminders:\nP2: [query: Which failure is visible?]",
  );
  expect(
    await todo({ op: "append", items: [duplicate] }, "append", [first, added, duplicate]),
  ).toBe("Pending Lorelum reminders:\nP2: [query: Which failure is visible?]");
});

test("a rejected init leaves previously registered reminders intact", async () => {
  const { todo } = harness();
  const task = "Review [query: Which contract applies?]";
  await todo({ op: "init", items: [task] }, "init", [task]);
  const rejected = "Rejected [query: Never committed?]";
  expect(
    await todo({ op: "init", items: [rejected, rejected] }, "init", [task], true),
  ).toBeUndefined();
  expect(await todo({ op: "init", items: ["Continue"] }, "init", ["Continue"])).toBe(
    "Pending Lorelum reminders:\nP1: [query: Which contract applies?]",
  );
});

test("successful query settles one ID and replay is blocked before execution", async () => {
  const { todo, lookup, finishLookup } = harness();
  const query = 'lore query "How should recovery work?" --todo P1';
  await todo({ op: "init" }, "init", [
    "Design [query: How should recovery work?]",
    "Read [get: sample.recovery]",
  ]);
  const command = (await lookup(query))?.input?.command as string;
  expect(await lookup(query, "concurrent")).toMatchObject({
    block: true,
    reason: expect.stringContaining("already running"),
  });
  const response = {
    command: "query",
    ok: true,
    data: { results: [{ practiceId: "sample.recovery" }] },
  };
  expect(await finishLookup(command, response)).toEqual([
    JSON.stringify(response),
    "Lorelum reminder P1 completed.",
  ]);
  expect(await lookup(query)).toMatchObject({
    block: true,
    reason: expect.stringContaining("settled"),
  });
  expect(await todo({ op: "init" }, "init", ["Continue"])).toBe(
    "Pending Lorelum reminders:\nP2: [get: sample.recovery]",
  );
});

test("preparation, incomplete envelopes and command errors keep a query pending", async () => {
  const { todo, lookup, finishLookup } = harness();
  const query = 'lore query "How should recovery work?" --todo P1';
  await todo({ op: "init" }, "init", ["Design [query: How should recovery work?]"]);
  for (const [data, isError] of [
    [{ state: "preparing" }, false],
    [{ results: [] }, false],
    [{ results: [{ practiceId: "sample.recovery" }] }, true],
  ] as const) {
    const command = (await lookup(query))?.input?.command as string;
    expect(
      (await finishLookup(command, { command: "query", ok: true, data }, isError))?.at(-1),
    ).toBe("Lorelum reminder P1 remains pending.");
  }
});

test("a finished empty query settles only its ID and blocks replay", async () => {
  const { todo, lookup, finishLookup } = harness();
  const query = 'lore query "How should recovery work?" --todo P1';
  await todo({ op: "init" }, "init", [
    "Design [query: How should recovery work?]",
    "Read [get: sample.recovery]",
  ]);
  const command = (await lookup(query))?.input?.command as string;
  const response = {
    command: "query",
    ok: true,
    data: { results: [], empty: { reason: "corpus-empty", nextAction: "finish-lookup" } },
  };
  expect(await finishLookup(command, response)).toEqual([
    JSON.stringify(response),
    "Lorelum reminder P1 completed.",
  ]);
  expect(await todo({ op: "init" }, "init", ["Continue"])).toBe(
    "Pending Lorelum reminders:\nP2: [get: sample.recovery]",
  );
  expect(await lookup(query)).toMatchObject({
    block: true,
    reason: expect.stringContaining("settled"),
  });
});

test("get requires the registered ID and full body", async () => {
  const { todo, lookup, finishLookup } = harness();
  await todo({ op: "init" }, "init", ["Read [get: sample.recovery]"]);
  expect(await lookup("lore get other.practice --todo P1")).toMatchObject({ block: true });
  const get = "lore get sample.recovery --todo P1";
  for (const practice of [{ id: "sample.recovery" }, { id: "other.practice", body: "Other" }]) {
    const command = (await lookup(get))?.input?.command as string;
    expect(
      (await finishLookup(command, { command: "get", ok: true, data: { practice } }))?.at(-1),
    ).toBe("Lorelum reminder P1 remains pending.");
  }
  const command = (await lookup(get))?.input?.command as string;
  expect(
    (
      await finishLookup(command, {
        command: "get",
        ok: true,
        data: { practice: { id: "sample.recovery", body: "Recover explicitly." } },
      })
    )?.at(-1),
  ).toBe("Lorelum reminder P1 completed.");
});

test("overlapping appends retain distinct IDs and register a shared marker only once", async () => {
  const host = harness();
  const first = "A [get: first] [get: shared]";
  const second = "B [get: second] [get: shared]";
  await Promise.all(
    [first, second].map((item) =>
      host.todo({ op: "append", items: [item] }, "append", [first, second]),
    ),
  );
  await host.restore(host.branch());
  expect(await host.todo({ op: "init" }, "init", ["Continue"])).toBe(
    "Pending Lorelum reminders:\nP1: [get: first]\nP2: [get: shared]\nP3: [get: second]",
  );
});

test("rebuilding inherited markers succeeds without a writable fork directory", async () => {
  const host = harness("fork");
  const tasks = ["Review [get: first]", "Verify [get: second]"];
  await host.todo({ op: "init" }, "init", tasks);
  await host.cancel("P2");
  await host.restore(host.branch(), "fork");
  expect(await host.todo({ op: "init" }, "init", tasks)).toBe(
    "Pending Lorelum reminders:\nP1: [get: first]",
  );
});

test("a large inherited reminder record restores on both paths while dismissal is path-local", async () => {
  const host = harness();
  const question = "Why?".repeat(9_000);
  await host.todo({ op: "init" }, "init", [
    `Review [query: ${question}]`,
    "Read [get: match.exact]",
  ]);
  const common = host.branch();
  await host.cancel("P1", true);
  await host.restore(host.branch());
  expect(await host.todo({ op: "init" }, "init", ["Continue"])).toContain(question);
  await host.cancel("P1");
  const dismissed = host.branch();
  await host.restore(common, "fork");
  expect(await host.todo({ op: "init" }, "init", ["Continue"])).toContain(question);
  await host.restore(dismissed);
  expect(await host.todo({ op: "init" }, "init", ["Continue"])).toBe(
    "Pending Lorelum reminders:\nP2: [get: match.exact]",
  );
  expect(await host.lookup("lore reminder dismiss P1")).toMatchObject({
    block: true,
    reason: expect.stringContaining("settled"),
  });
});

test("the CLI receipt settles only its branch when the committed file is lost", async () => {
  const host = harness();
  await host.todo({ op: "init" }, "init", ["Read [get: first]", "Read [get: second]"]);
  const common = host.branch();
  await host.cancel("P2", false, (record) => {
    rmSync(`${record}.json`);
    // A successful rename consumed the scope. A subsequent cleanup here would fail.
    mkdirSync(`${record}.pending`);
  });
  const confirmed = host.branch();
  const rebuild = () => host.todo({ op: "init" }, "init", ["Continue"]);
  expect(await rebuild()).toBe("Pending Lorelum reminders:\nP1: [get: first]");
  await host.restore(common);
  expect(await rebuild()).toContain("P2: [get: second]");
  await host.restore(confirmed);
  expect(await rebuild()).toBe("Pending Lorelum reminders:\nP1: [get: first]");
  expect(await host.lookup("lore get second --todo P2")).toMatchObject({ block: true });
});

test("a commit without a host receipt still closes the ID on the prepared branch", async () => {
  const host = harness();
  await host.todo({ op: "init" }, "init", ["Read [get: first]", "Read [get: second]"]);
  let withoutReceipt = host.branch();
  await host.cancel("P2", false, () => {
    withoutReceipt = host.branch();
  });
  await host.restore(withoutReceipt);
  expect(await host.todo({ op: "init" }, "init", ["Continue"])).toBe(
    "Pending Lorelum reminders:\nP1: [get: first]",
  );
});

test("bound lookups quote the registered literal and require an exit in the same Bash call", async () => {
  const host = harness();
  const question = 'At 90% or %PATH%, what about O\'Brien, "$HOME", C:\\tmp, `x` and $(x)?';
  await host.todo({ op: "init" }, "init", [`Check [query: ${question}]`]);
  const word = `"${question.replaceAll('"', '\\"')}"`;
  expect(await host.lookup(`lore query ${word}`)).toBeUndefined();
  expect(await host.lookup('lore query "What does --todo P1 do?"')).toBeUndefined();
  expect(await host.lookup(`lore query ${word} --todo P1 && echo other`)).toMatchObject({
    block: true,
  });
  expect(await host.lookup('lore query "At 91%" --todo P1')).toMatchObject({ block: true });
  const prepared = await host.lookup(`lore.cmd query ${word} --todo P1`);
  expect(prepared?.input?.pty).toBe(true);
  const command = prepared?.input?.command as string;
  expect(command).toStartWith(
    `printf '%s' '${question.replaceAll("'", "'\\''")}' | lore.cmd query --json --omp-reminder-stdin > `,
  );
  const result = await host.finishLookup(command, {
    command: "query",
    ok: true,
    data: { results: [{}] },
  });
  expect(result?.at(-1)).toBe("Lorelum reminder P1 completed.");
});
