import { expect, test } from "bun:test";
import type { ReadHint } from "@lorelum/backend/client";

import { READ_HINTS_MAX_BYTES, renderReadHints } from "./render";

const byteLength = (text: string) => Buffer.byteLength(text, "utf8");

test("keeps short sessions entirely in full-detail tier when everything fits", () => {
  const hints: ReadHint[] = Array.from({ length: 4 }, (_, index) => ({
    id: `sample.practice-${index}`,
    digest: `private-digest-${index}`,
    title: `Short title ${index}`,
    appliesWhen: `When deciding case ${index}`,
  }));
  const rendered = renderReadHints(hints);
  expect(rendered).toBeDefined();
  expect(byteLength(rendered!)).toBeLessThanOrEqual(READ_HINTS_MAX_BYTES);
  const entries = rendered!
    .split("\n")
    .filter((line) => line.startsWith("- {"))
    .map(
      (line) => JSON.parse(line.slice(2)) as { id: string; title: string; appliesWhen?: string },
    );
  expect(entries).toHaveLength(4);
  for (const entry of entries) {
    expect(entry.appliesWhen).toBeDefined();
  }
});

test("keeps subagent candidate context bounded in UTF-8 bytes, uses two-tier id+title overflow, and remains metadata-only", () => {
  const hints: ReadHint[] = Array.from({ length: 50 }, (_, index) => ({
    id: `sample.practice-${index}`,
    digest: `private-digest-${index}`,
    title: "A".repeat(200),
    appliesWhen: "B".repeat(200),
  }));
  const rendered = renderReadHints(hints);
  expect(rendered).toBeDefined();
  expect(byteLength(rendered!)).toBeLessThanOrEqual(READ_HINTS_MAX_BYTES);
  expect(rendered).toContain("sample.practice-0");
  expect(rendered).not.toContain("sample.practice-49");
  expect(rendered).not.toContain("private-digest");
  expect(rendered).not.toContain("packName");

  const entries = rendered!
    .split("\n")
    .filter((line) => line.startsWith("- {"))
    .map(
      (line) => JSON.parse(line.slice(2)) as { id: string; title: string; appliesWhen?: string },
    );
  // Top 3 keep full detail; subsequent entries drop appliesWhen to fit more hints.
  expect(entries.length).toBeGreaterThan(5);
  expect(entries.slice(0, 3).every((entry) => entry.appliesWhen === "B".repeat(120))).toBe(true);
  expect(entries.slice(3).every((entry) => entry.appliesWhen === undefined)).toBe(true);
  expect(entries.every((entry) => entry.title === "A".repeat(100))).toBe(true);
});

test("enforces the 2000-byte budget for CJK metadata and avoids splitting surrogate pairs at slice boundaries", () => {
  const cjkHints: ReadHint[] = Array.from({ length: 30 }, (_, index) => ({
    id: `zh.practice-${index}`,
    digest: `d-${index}`,
    title: "中文实践标题".repeat(20),
    appliesWhen: "当修改关键状态或并发写入边界时".repeat(10),
  }));
  const renderedCjk = renderReadHints(cjkHints);
  expect(renderedCjk).toBeDefined();
  expect(byteLength(renderedCjk!)).toBeLessThanOrEqual(READ_HINTS_MAX_BYTES);

  const boundaryHints: ReadHint[] = [
    {
      id: "unicode.boundary",
      digest: "d-boundary",
      title: `${"a".repeat(99)}🚀tail`,
      appliesWhen: `${"b".repeat(119)}🚀tail`,
    },
  ];
  const renderedBoundary = renderReadHints(boundaryHints);
  expect(renderedBoundary).toBeDefined();
  expect(byteLength(renderedBoundary!)).toBeLessThanOrEqual(READ_HINTS_MAX_BYTES);
  const [entry] = renderedBoundary!
    .split("\n")
    .filter((line) => line.startsWith("- {"))
    .map(
      (line) => JSON.parse(line.slice(2)) as { id: string; title: string; appliesWhen?: string },
    );
  expect(entry).toEqual({
    id: "unicode.boundary",
    title: "a".repeat(99),
    appliesWhen: "b".repeat(119),
  });
});

test("renders more realistic long-session hints via id+title second tier", () => {
  const hints: ReadHint[] = Array.from({ length: 15 }, (_, index) => ({
    id: `backend-engineering.state.practice-example-${index}`,
    digest: `d-${index}`,
    title: `Keep state transitions atomic and explicit ${index}`,
    appliesWhen:
      "When coordinating concurrent state updates, persisted checkpoints, or retryable mutations",
  }));
  const rendered = renderReadHints(hints);
  expect(rendered).toBeDefined();
  expect(byteLength(rendered!)).toBeLessThanOrEqual(READ_HINTS_MAX_BYTES);
  const entries = rendered!
    .split("\n")
    .filter((line) => line.startsWith("- {"))
    .map(
      (line) => JSON.parse(line.slice(2)) as { id: string; title: string; appliesWhen?: string },
    );
  expect(entries.length).toBeGreaterThanOrEqual(9);
  expect(entries.slice(0, 3).every((entry) => entry.appliesWhen !== undefined)).toBe(true);
  expect(entries.slice(3).every((entry) => entry.appliesWhen === undefined)).toBe(true);
});
