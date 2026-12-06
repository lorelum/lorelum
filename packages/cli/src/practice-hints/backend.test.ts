import { expect, test } from "bun:test";
import type { ReadHint } from "@lorelum/backend/client";

import { createOptionalPracticeHints } from "./backend.js";

const hint: ReadHint = {
  id: "sample.read",
  digest: "digest",
  title: "Read a Practice",
};

function clearSessionEnvironment(): () => void {
  const previousHostKey = process.env.LORELUM_HOST_KEY;
  const previousSessionId = process.env.LORELUM_HOST_SESSION_ID;
  delete process.env.LORELUM_HOST_KEY;
  delete process.env.LORELUM_HOST_SESSION_ID;
  return () => {
    if (previousHostKey === undefined) delete process.env.LORELUM_HOST_KEY;
    else process.env.LORELUM_HOST_KEY = previousHostKey;
    if (previousSessionId === undefined) delete process.env.LORELUM_HOST_SESSION_ID;
    else process.env.LORELUM_HOST_SESSION_ID = previousSessionId;
  };
}

test("forwards bound successful reads and recent hint queries to a connected Backend", async () => {
  const restoreSessionEnvironment = clearSessionEnvironment();
  const calls: unknown[] = [];
  try {
    process.env.LORELUM_HOST_KEY = "codex";
    process.env.LORELUM_HOST_SESSION_ID = "parent";
    const hints = createOptionalPracticeHints(async () => ({
      async recordSuccessfulGet(cwd, value, session, options) {
        calls.push(["get", cwd, value, session, options?.deadline]);
      },
      async readRecentHints(hostKey, sessionId, options) {
        calls.push(["read", hostKey, sessionId, options?.deadline]);
        return [hint];
      },
    }));
    await hints.recordSuccessfulGet("/work/src", hint);
    expect(await hints.readRecentHints("codex", "parent")).toEqual([hint]);
  } finally {
    restoreSessionEnvironment();
  }
  expect(calls.map((call) => (call as unknown[])[0])).toEqual(["get", "read"]);
  expect((calls[0] as unknown[]).slice(1, 4)).toEqual([
    "/work/src",
    hint,
    { hostKey: "codex", sessionId: "parent" },
  ]);
  for (const call of calls) {
    expect((call as unknown[]).at(-1)).toBeGreaterThan(Date.now() - 350);
  }
});

test("skips Backend connection when unbound and swallows Backend errors when bound", async () => {
  const restoreSessionEnvironment = clearSessionEnvironment();
  let connections = 0;
  const hints = createOptionalPracticeHints(async () => {
    connections += 1;
    throw new Error("Backend unavailable");
  });
  try {
    await expect(hints.recordSuccessfulGet("/work", hint)).resolves.toBeUndefined();
    expect(connections).toBe(0);

    process.env.LORELUM_HOST_KEY = "codex";
    process.env.LORELUM_HOST_SESSION_ID = "parent";
    await expect(hints.recordSuccessfulGet("/work", hint)).resolves.toBeUndefined();
    await expect(hints.readRecentHints("codex", "parent")).resolves.toEqual([]);
    expect(connections).toBe(2);
  } finally {
    restoreSessionEnvironment();
  }
});

test("reports only when SessionRef environment variables are complete and valid", async () => {
  const restoreSessionEnvironment = clearSessionEnvironment();
  const sessions: (unknown | undefined)[] = [];
  const hints = createOptionalPracticeHints(async () => ({
    async recordSuccessfulGet(_cwd, _value, session) {
      sessions.push(session);
    },
    async readRecentHints() {
      return [];
    },
  }));

  try {
    process.env.LORELUM_HOST_KEY = "codex";
    process.env.LORELUM_HOST_SESSION_ID = "parent-session";
    await hints.recordSuccessfulGet("/work", hint);

    process.env.LORELUM_HOST_SESSION_ID = "";
    await hints.recordSuccessfulGet("/work", hint);

    process.env.LORELUM_HOST_KEY = "unsupported-host";
    process.env.LORELUM_HOST_SESSION_ID = "parent-session";
    await hints.recordSuccessfulGet("/work", hint);

    delete process.env.LORELUM_HOST_KEY;
    await hints.recordSuccessfulGet("/work", hint);
  } finally {
    restoreSessionEnvironment();
  }

  expect(sessions).toEqual([{ hostKey: "codex", sessionId: "parent-session" }]);
});

test("omp successful-get reporting uses its validated session identity", async () => {
  const restoreSessionEnvironment = clearSessionEnvironment();
  const sessions: unknown[] = [];
  const hints = createOptionalPracticeHints(async () => ({
    async recordSuccessfulGet(_cwd, _hint, session) {
      sessions.push(session);
    },
    async readRecentHints() {
      return [];
    },
  }));
  try {
    process.env.LORELUM_HOST_KEY = "omp";
    process.env.LORELUM_HOST_SESSION_ID = "actual-omp-session";
    await hints.recordSuccessfulGet("/work", hint);
  } finally {
    restoreSessionEnvironment();
  }
  expect(sessions).toEqual([{ hostKey: "omp", sessionId: "actual-omp-session" }]);
});

test("bridge diagnostics distinguish optional Backend failure from empty candidates", async () => {
  const unavailable = createOptionalPracticeHints(
    async () => {
      throw new Error("authenticated Backend unavailable");
    },
    {
      onReadHintsError(error) {
        throw error;
      },
    },
  );
  await expect(unavailable.readRecentHints("omp", "parent")).rejects.toThrow(
    "authenticated Backend unavailable",
  );
  await expect(unavailable.recordSuccessfulGet("/work", hint)).resolves.toBeUndefined();
  const empty = createOptionalPracticeHints(
    async () => ({
      async recordSuccessfulGet() {},
      async readRecentHints() {
        return [];
      },
    }),
    {
      onReadHintsError() {
        throw new Error("empty hints are not a failure");
      },
    },
  );
  await expect(empty.readRecentHints("omp", "parent")).resolves.toEqual([]);
});
