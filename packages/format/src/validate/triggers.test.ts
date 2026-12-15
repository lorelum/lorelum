import { describe, expect, test } from "bun:test";

import { formatPracticeMarkdown } from "../localization";
import { isBroadTriggerPath, validatePack } from "./index";

function samplePack(triggers?: unknown) {
  return {
    pack: { name: "sample-pack", version: "0.1.0" },
    practices: [
      {
        id: "sample.topic.rule",
        title: "Keep migrations safe",
        stage: "persistence",
        tech_stack: ["sql"],
        applies_when: "When changing database migration scripts.",
        severity: "warn",
        body: "Use additive migrations.",
        ...(triggers === undefined ? {} : { triggers }),
      },
    ],
    decisions: [],
  };
}

describe("trigger validation and broad-glob warnings", () => {
  test("detects overly broad path globs while allowing narrow directories and filenames", () => {
    for (const broad of [
      "*",
      "**",
      "**/*",
      "**/**",
      "*.*",
      "**/*.*",
      "*.ts",
      "**/*.ts",
      "**/*.tsx",
      "**/*.py",
      "**/*.{ts,tsx}",
      "!README.md",
    ]) {
      expect(isBroadTriggerPath(broad)).toBe(true);
    }

    for (const narrow of [
      "src/auth/**",
      "migrations/*.sql",
      "**/migrations/**/*.sql",
      "**/Dockerfile*",
      "**/hooks.json",
      "package.json",
      ".github/workflows/*.yml",
      "prisma/schema.prisma",
    ]) {
      expect(isBroadTriggerPath(narrow)).toBe(false);
    }
  });

  test("emits non-blocking broad-trigger-path warning by default and honors warnBroadTriggerPaths: false", () => {
    const pack = samplePack({ paths: ["**/*.ts", "src/auth/**"] });

    const defaultReport = validatePack(pack);
    expect(defaultReport.valid).toBe(true);
    expect(defaultReport.warnings).toContainEqual(
      expect.objectContaining({
        level: "warning",
        code: "broad-trigger-path",
        path: "practices[0].triggers.paths[0]",
      }),
    );
    expect(
      defaultReport.warnings.filter((entry) => entry.code === "broad-trigger-path"),
    ).toHaveLength(1);

    const silencedReport = validatePack(pack, { warnBroadTriggerPaths: false });
    expect(silencedReport.valid).toBe(true);
    expect(
      silencedReport.warnings.filter((entry) => entry.code === "broad-trigger-path"),
    ).toHaveLength(0);
  });

  test("accepts empty triggers without errors or warnings", () => {
    const report = validatePack(samplePack({ events: [], paths: [] }));
    expect(report.valid).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.warnings.filter((entry) => entry.code === "broad-trigger-path")).toEqual([]);
  });

  test("formats Practice frontmatter with deterministic triggers key ordering", async () => {
    const input = [
      "---",
      "triggers:",
      "  paths:",
      "    - migrations/**",
      "  events:",
      "    - before_commit",
      "title: Keep migrations safe",
      "id: sample.topic.rule",
      "stage: persistence",
      "tech_stack:",
      "  - sql",
      "applies_when: When changing database migration scripts.",
      "---",
      "",
      "Use additive migrations.",
      "",
    ].join("\n");

    const formatted = await formatPracticeMarkdown(input);
    expect(formatted).toContain(
      "triggers:\n  events:\n    - before_commit\n  paths:\n    - migrations/**\n",
    );
    expect(await formatPracticeMarkdown(formatted)).toBe(formatted);
  });
});
