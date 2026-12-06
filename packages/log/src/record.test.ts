import { expect, test } from "bun:test";

import { createLogRecord, DEFAULT_LOG_RECORD_BYTES, serializeLogRecord } from "./record";

test("serializes a native Error when an event supplies an explicit timestamp", () => {
  const record = createLogRecord({
    time: "2026-09-21T00:00:00.000Z",
    level: "error",
    source: "cli.query",
    message: "query.failed",
    error: new Error("preserve this stack"),
  });
  expect(record.error).toEqual(
    expect.objectContaining({ name: "Error", message: "preserve this stack" }),
  );
  expect(record.error?.stack).toContain("preserve this stack");
  expect(serializeLogRecord(record)).toContain("preserve this stack");
});

test("bounds producer context at the default transport limit before sink encoding", () => {
  const record = createLogRecord({
    level: "info",
    source: "backend",
    message: "large-context",
    requestId: "request-1",
    context: { output: "x".repeat(DEFAULT_LOG_RECORD_BYTES) },
  });
  expect(record).toMatchObject({
    message: "large-context",
    requestId: "request-1",
    truncated: true,
  });
  expect(record.context?.output).toBeUndefined();
  expect(Buffer.byteLength(JSON.stringify(record), "utf8")).toBeLessThanOrEqual(
    DEFAULT_LOG_RECORD_BYTES,
  );
  expect(JSON.parse(serializeLogRecord(record))).toEqual(record);
});

test("honors explicit transport bounds for both events and existing records", () => {
  const input = {
    level: "info" as const,
    source: "backend",
    message: "bounded-context",
    context: { output: "x".repeat(1_024) },
  };
  const full = createLogRecord(input, { maxBytes: 2_048 });
  expect(full.context?.output).toBe(input.context.output);
  const bounded = createLogRecord(full, { maxBytes: 256 });
  expect(bounded.truncated).toBe(true);
  expect(bounded.context?.output).toBeUndefined();
  expect(Buffer.byteLength(JSON.stringify(bounded), "utf8")).toBeLessThanOrEqual(256);
  const compact = createLogRecord({ ...input, message: "x".repeat(1_024) }, { maxBytes: 256 });
  expect(compact.message).toBe("Log record exceeded the transport limit.");
  expect(compact.truncated).toBe(true);
});

test("serializes error code, nested cause chain, and AggregateError entries while redacting Bearer tokens", () => {
  const leaf = Object.assign(new Error("connect ECONNREFUSED Bearer secret-token-123"), {
    code: "ECONNREFUSED",
  });
  const aggregate = new AggregateError([leaf], "multiple failures");
  const outer = Object.assign(new Error("outer wrapper", { cause: aggregate }), {
    code: "backend.failed",
  });
  // Verify cycle safety does not throw.
  (leaf as { cause?: unknown }).cause = outer;

  const record = createLogRecord({
    level: "error",
    source: "cli.update",
    message: "command.failed",
    error: outer,
    context: { nestedError: leaf },
  });

  expect(record.error).toMatchObject({
    name: "Error",
    code: "backend.failed",
    message: "outer wrapper",
    cause: {
      name: "AggregateError",
      message: "multiple failures",
      errors: [
        expect.objectContaining({
          name: "Error",
          code: "ECONNREFUSED",
          message: "connect ECONNREFUSED Bearer [redacted]",
        }),
      ],
    },
  });
  expect(JSON.stringify(record)).not.toContain("secret-token-123");
});

test("retains compact error summary on transport truncation and fits newline within maxBytes", () => {
  const root = Object.assign(new Error("HTTP 403 rate limit exceeded"), { code: "http-403" });
  const outer = Object.assign(new Error("update unavailable", { cause: root }), {
    code: "update.unavailable",
  });
  const record = createLogRecord(
    {
      level: "error",
      source: "cli.update",
      message: "command.failed",
      context: { blob: "x".repeat(DEFAULT_LOG_RECORD_BYTES) },
      error: outer,
    },
    { maxBytes: 1_024 },
  );

  expect(record.truncated).toBe(true);
  expect(record.error).toMatchObject({
    code: "update.unavailable",
    message: "update unavailable",
    cause: {
      code: "http-403",
      message: "HTTP 403 rate limit exceeded",
    },
  });
  expect(Buffer.byteLength(serializeLogRecord(record), "utf8")).toBeLessThanOrEqual(1_024);
});

test("never skips sanitization or diagnosticLevel stripping for raw objects with time/source/message", () => {
  const record = createLogRecord({
    time: "2026-12-06T00:00:00.000Z",
    level: "info",
    source: "cli.query",
    message: "raw.input",
    diagnosticLevel: "debug",
    context: {
      authorization: "Bearer raw-secret-value",
      nested: { api_key: "secret-key", big: 42n },
    },
  });
  const serialized = serializeLogRecord(record);
  expect(serialized).not.toContain("raw-secret-value");
  expect(serialized).not.toContain("secret-key");
  expect(serialized).not.toContain("diagnosticLevel");
  expect(record.context?.nested).toEqual({ big: "42" });
});

test("handles cyclic arrays without throwing during sanitization", () => {
  const cyclic: unknown[] = ["ok"];
  cyclic.push(cyclic);
  const record = createLogRecord({
    level: "info",
    source: "cli.test",
    message: "cyclic.array",
    context: { cyclic },
  });
  expect(record.context?.cyclic).toEqual(["ok", "[circular]"]);
});

test("redacts Bearer tokens in plain error code, preserves truncated on reparse, and freezes records", () => {
  const withPlainError = createLogRecord({
    level: "error",
    source: "cli.fetch",
    message: "fetch.failed",
    error: { name: "FetchFailure", message: "request failed", code: "Bearer synthetic-secret" },
  });
  expect(serializeLogRecord(withPlainError)).not.toContain("synthetic-secret");
  expect(Object.isFrozen(withPlainError)).toBe(true);

  const truncated = createLogRecord(
    {
      level: "info",
      source: "backend",
      message: "large",
      context: { blob: "x".repeat(1_024) },
    },
    { maxBytes: 256 },
  );
  expect(truncated.truncated).toBe(true);
  const reparsed = createLogRecord(JSON.parse(serializeLogRecord(truncated)) as never);
  expect(reparsed.truncated).toBe(true);
  expect(reparsed.context?.truncated).toBeUndefined();
});
