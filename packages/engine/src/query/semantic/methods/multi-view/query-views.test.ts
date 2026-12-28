import { expect, test } from "bun:test";

import { projectMultiViewQuery } from "./query-views";

test("keeps the compacted whole-query view alongside independent clauses", () => {
  const input =
    "I am opening a PR that fixes a React cache bug; a reviewer will see it without our chat history, so make the context self-contained.";
  const views = projectMultiViewQuery(input);

  expect(views.map((view) => view.text)).toEqual([
    input,
    "I am opening a PR that fixes a React cache bug",
    "a reviewer will see it without our chat history",
    "so make the context self-contained",
  ]);
  expect(views.map((view) => view.weight)).toEqual([0.5, 1, 1, 1]);
  expect(views.map((view) => view.inputKey)).toEqual([
    "whole:0000",
    "clause:0000",
    "clause:0001",
    "clause:0002",
  ]);
});

test("splits CJK clauses alongside whole-query context and keeps one view for an atomic query", () => {
  const cjk = "检查缓存去重；保留请求隔离，确保每个用户只看到自己的数据。";
  expect(projectMultiViewQuery(cjk).map((view) => view.text)).toEqual([
    cjk,
    "检查缓存去重",
    "保留请求隔离",
    "确保每个用户只看到自己的数据",
  ]);

  const atomic = projectMultiViewQuery("去重");
  expect(atomic.map((view) => view.text)).toEqual(["去重"]);
  expect(atomic.map((view) => view.inputKey)).toEqual(["clause:0000"]);
});
