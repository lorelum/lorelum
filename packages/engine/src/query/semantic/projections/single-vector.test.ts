import { expect, test } from "bun:test";

import { canonicalizePractice } from "../../../local-store/model";
import {
  projectSingleVectorDocument,
  singleVectorDocumentProjection,
  singleVectorDocumentProjectionRecipe,
} from "./single-vector";

function practice(body?: string) {
  return {
    practiceId: "platform.baseline",
    sources: [],
    ...canonicalizePractice({
      id: "platform.baseline",
      title: "Baseline",
      applies_when: "A complete request needs context.",
      tech_stack: ["typescript", "bun"],
      stage: "implementation",
      severity: "warn",
      anti_patterns: [
        { id: "drop-context", name: "Dropping context", description: "Do not omit the premise." },
      ],
      ...(body === undefined ? {} : { body }),
    }),
  };
}

test("single-vector restores every original field, label, ID and field order", () => {
  const result = singleVectorDocumentProjection.project(
    practice("## Details\n\nKeep the complete body."),
  );
  expect(result.inputs).toHaveLength(1);
  expect(result.inputs[0]).toMatchObject({ inputKey: "full:0000", channel: "full", ordinal: 0 });
  expect(result.inputs[0]!.text).toBe(
    [
      "Practice: platform.baseline",
      "Title: Baseline",
      "Applies when: A complete request needs context.",
      "Tech stack: typescript, bun",
      "Stage: implementation",
      "Anti-patterns:\ndrop-context\nDropping context\nDo not omit the premise.",
      "Guidance:\n## Details\n\nKeep the complete body.",
    ].join("\n\n"),
  );
});

test("full text remains one input without truncation or chunking and absent body has no label", () => {
  const body = "长正文。".repeat(800);
  const long = singleVectorDocumentProjection.project(practice(body));
  expect(long.inputs).toHaveLength(1);
  expect(long.inputs[0]!.text).toEndWith(body);
  expect(singleVectorDocumentProjection.project(practice()).inputs[0]!.text).not.toContain(
    "Guidance:",
  );
});

test("textDigest depends only on text while inputDigest also binds the document projection version", () => {
  const first = singleVectorDocumentProjection.project(practice("first body"));
  const second = singleVectorDocumentProjection.project(practice("second body"));
  const revised = projectSingleVectorDocument(practice("first body"), {
    ...singleVectorDocumentProjectionRecipe,
    version: 2,
  });
  expect(first.inputs[0]!.inputKey).toBe(second.inputs[0]!.inputKey);
  expect(first.inputs[0]!.inputDigest).not.toBe(second.inputs[0]!.inputDigest);
  expect(first.inputs[0]!.textDigest).not.toBe(second.inputs[0]!.textDigest);
  // Same text under a bumped projection version keeps textDigest (vector-cache reusable) while changing inputDigest.
  expect(first.inputs[0]!.textDigest).toBe(revised.inputs[0]!.textDigest);
  expect(first.inputs[0]!.inputDigest).not.toBe(revised.inputs[0]!.inputDigest);
});
