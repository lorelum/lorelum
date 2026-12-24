import { describe, expect, test } from "bun:test";
import { sessionRefFromEnvironment } from "./session-ref.js";

describe("sessionRefFromEnvironment", () => {
  test("derives the dsh identity from the shell tool environment", () => {
    expect(
      sessionRefFromEnvironment({ DSH_SHELL: "1", DSH_SESSION_ID: "session-0b5f6e1c" }),
    ).toEqual({ hostKey: "dsh", sessionId: "session-0b5f6e1c" });
  });

  test("explicit Lorelum identity wins over the dsh environment", () => {
    expect(
      sessionRefFromEnvironment({
        LORELUM_HOST_KEY: "codex",
        LORELUM_HOST_SESSION_ID: "codex-session",
        DSH_SHELL: "1",
        DSH_SESSION_ID: "session-0b5f6e1c",
      }),
    ).toEqual({ hostKey: "codex", sessionId: "codex-session" });
  });

  test("an invalid explicit identity still falls back to the dsh environment", () => {
    expect(
      sessionRefFromEnvironment({
        LORELUM_HOST_KEY: "unknown-host",
        LORELUM_HOST_SESSION_ID: "x",
        DSH_SHELL: "1",
        DSH_SESSION_ID: "session-1",
      }),
    ).toEqual({ hostKey: "dsh", sessionId: "session-1" });
  });

  test.each([
    [{ DSH_SESSION_ID: "session-1" }],
    [{ DSH_SHELL: "0", DSH_SESSION_ID: "session-1" }],
    [{ DSH_SHELL: "1" }],
    [{ DSH_SHELL: "1", DSH_SESSION_ID: "../outside" }],
    [{ DSH_SHELL: "1", DSH_SESSION_ID: "" }],
  ])("does not derive an identity from %j", (environment) => {
    expect(sessionRefFromEnvironment(environment)).toBeUndefined();
  });
});
