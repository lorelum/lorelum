import { describe, expect, mock, test } from "bun:test";
import type { ListPackDetailsResult } from "@lorelum/engine";
import { run } from "../../main.js";
import type { HookServiceOverrides } from "../command.js";

class MemoryWriter {
  value = "";
  write(message: string): void {
    this.value += message;
  }
}

const details: ListPackDetailsResult = {
  generation: 1,
  effectiveRevision: 2,
  packs: [
    {
      name: "engineering",
      version: "0.1.0",
      packRoot: "/private/metadata-only",
      description: "Engineering guidance.",
      applies_to: ["typescript"],
    },
  ],
};

const services: HookServiceOverrides = {
  list: { listPackDetails: async () => details },
  storageRoot: { rootPath: "/default-store" },
};

async function invoke(payload: unknown, overrides: Partial<HookServiceOverrides> = {}) {
  const stdout = new MemoryWriter();
  const stderr = new MemoryWriter();
  const exitCode = await run(["hook", "dsh"], {
    stdin: { text: async () => (typeof payload === "string" ? payload : JSON.stringify(payload)) },
    stdout,
    stderr,
    hookServices: { ...services, ...overrides },
  });
  return { stdout: stdout.value, stderr: stderr.value, exitCode };
}

describe("lore hook dsh", () => {
  test("returns the shared Catalog and an update notice for an eligible main session", async () => {
    const poll = mock(async () => "A Lorelum update is available.");
    const result = await invoke(
      {
        event: "catalog",
        agentKind: "main",
        sessionId: "session-0b5f6e1c",
        checkUpdates: true,
      },
      { autoUpdate: { poll } },
    );
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("");
    expect(poll).toHaveBeenCalledWith(true);
    const response = JSON.parse(result.stdout);
    expect(response.additionalContext).toContain("- engineering: Engineering guidance.");
    expect(response.additionalContext).not.toContain("/private/metadata-only");
    expect(response.updateNotice).toBe("A Lorelum update is available.");
  });

  test("keeps the subagent Catalog off by default without reading the Store", async () => {
    const result = await invoke(
      { event: "catalog", agentKind: "sub" },
      {
        list: {
          async listPackDetails() {
            throw new Error("must not read the Store");
          },
        },
      },
    );
    expect(result.stdout).toBe("{}\n");
    expect(result.stderr).toBe("");
  });

  test("provides the subagent Catalog when the user opts in", async () => {
    const result = await invoke(
      { event: "catalog", agentKind: "sub" },
      { subagentPackCatalog: async () => true },
    );
    expect(JSON.parse(result.stdout).additionalContext).toContain("Engineering guidance.");
  });

  test("reads candidates under the dsh host key", async () => {
    const calls: unknown[] = [];
    const result = await invoke(
      { event: "read-hints", sessionId: "session-main" },
      {
        practiceHints: {
          async readRecentHints(hostKey, sessionId) {
            calls.push([hostKey, sessionId]);
            return [{ id: "sample.read", digest: "d", title: "Read candidate" }];
          },
        },
      },
    );
    expect(calls).toEqual([["dsh", "session-main"]]);
    expect(JSON.parse(result.stdout).additionalContext).toContain("sample.read");
  });

  test("an empty candidate list is a normal empty response", async () => {
    const result = await invoke(
      { event: "read-hints", sessionId: "session-main" },
      { practiceHints: { readRecentHints: async () => [] } },
    );
    expect(result.stdout).toBe("{}\n");
    expect(result.stderr).toBe("");
  });

  test.each([
    { event: "shell", sessionId: "session-main", command: "lore get sample.read" },
    { event: "reminder-directory", sessionId: "session-main" },
    { event: "read-hints", sessionId: "../outside" },
    { event: "read-hints", sessionId: "session-main", hostKey: "omp" },
    { event: "catalog", agentKind: "child" },
    "{",
  ])("degrades unsupported request %j without blocking dsh", async (payload) => {
    const result = await invoke(payload, {
      practiceHints: {
        readRecentHints: async () => {
          throw new Error("hints must not be called");
        },
      },
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("{}\n");
    expect(result.stderr).toContain("lore hook dsh degraded:");
    expect(result.stderr).not.toContain("must not be called");
  });

  test("a Store failure degrades instead of claiming no Packs are installed", async () => {
    const result = await invoke(
      { event: "catalog", agentKind: "main" },
      {
        list: {
          async listPackDetails() {
            throw new Error("Store unavailable");
          },
        },
      },
    );
    expect(result.stdout).toBe("{}\n");
    expect(result.stderr).toContain("Store unavailable");
  });
});
