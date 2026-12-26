import { describe, expect, test } from "bun:test";
import { HOST_KEYS } from "../runtime/session-ref.js";
import { run } from "../main.js";
import { parseHookInvocation } from "./command.js";
import { extractHookPayloadMeta } from "./parse-invocation.js";

class MemoryWriter {
  value = "";
  write(message: string): void {
    this.value += message;
  }
}

describe("Hook command selection", () => {
  test("exposes exactly the seven supported host keys", () => {
    expect([...HOST_KEYS]).toEqual(["agy", "codex", "cursor", "dsh", "workbuddy", "zcode", "omp"]);
  });

  test.each(["agy", "codex", "cursor", "dsh", "workbuddy", "zcode", "omp"] as const)(
    "%s accepts Store overrides in either position and preserves its host identity",
    (host) => {
      expect(parseHookInvocation(["hook", host, "--store-root", "isolated-store"])).toEqual({
        host,
        storeRoot: "isolated-store",
      });
      expect(parseHookInvocation(["--store-root=isolated-store", "hook", host])).toEqual({
        host,
        storeRoot: "isolated-store",
      });
      expect(parseHookInvocation(["hook", host, "extra"])).toBeUndefined();
    },
  );

  test.each([{ argv: ["--debug", "hook", "codex"] }, { argv: ["hook", "codex", "--debug"] }])(
    "accepts debug in argv %j",
    ({ argv }) => {
      expect(parseHookInvocation(argv)).toEqual({ host: "codex", debug: true });
    },
  );

  test.each([
    { argv: ["hook", "omp", "extra"] },
    { argv: ["hook", "omp", "--json"] },
    { argv: ["hook", "omp", "--store-root"] },
    { argv: ["hook", "omp", "--store-root="] },
    { argv: ["hook", "omp", "--debug", "--debug"] },
    { argv: ["hook", "omp", "--store-root=/one", "--store-root=/two"] },
    { argv: ["hook", "pi"] },
  ])("rejects invalid argv %j through ordinary CLI usage errors", async ({ argv }) => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();
    let inputRead = false;
    const exitCode = await run([...argv], {
      stdin: {
        async text() {
          inputRead = true;
          return '{"event":"catalog"}';
        },
      },
      stdout,
      stderr,
    });
    expect(exitCode).toBe(2);
    expect(inputRead).toBe(false);
  });

  test("extracts camelCase Antigravity event and conversationId for session log grouping", () => {
    expect(
      extractHookPayloadMeta("agy", {
        hookEventName: "PreInvocation",
        conversationId: "conv-123",
      }),
    ).toEqual({
      event: "PreInvocation",
      session: { hostKey: "agy", sessionId: "conv-123" },
    });
  });

  test("keeps Hook stdin read errors fail-open with native fallback JSON and exit 0", async () => {
    const stdout = new MemoryWriter();
    const stderr = new MemoryWriter();
    const exitCode = await run(["hook", "zcode"], {
      stdin: {
        async text() {
          throw new Error("simulated EISDIR");
        },
      },
      stdout,
      stderr,
    });
    expect(exitCode).toBe(0);
    expect(JSON.parse(stdout.value)).toEqual({ continue: true });
    expect(stderr.value).toContain("simulated EISDIR");
  });
});
