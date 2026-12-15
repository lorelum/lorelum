import { describe, expect, test } from "bun:test";

import { layeredDesignPractice } from "@lorelum/format/fixtures";

import { canonicalizePractice } from "./canonical-practice";

describe("canonicalizePractice", () => {
  test("uses fixed keys, defaults, LF line endings, and excludes check", () => {
    const result = canonicalizePractice({
      ...layeredDesignPractice,
      severity: undefined,
      body: "line one\r\nline two\rline three",
      anti_patterns: [
        {
          id: "api.direct-axios-in-component",
          name: "Direct axios",
          description: "Avoid it\r\nUse a hook.",
          check: { experimental: true },
        },
      ],
    });

    expect(result.canonicalContent).toBe(
      '{"id":"react.api.layered-design","title":"Layered API Design","stage":"api-layer","tech_stack":["react","typescript"],"applies_when":"building an API layer in a React SPA","severity":"warn","body":"line one\\nline two\\nline three","anti_patterns":[{"id":"api.direct-axios-in-component","name":"Direct axios","description":"Avoid it\\nUse a hook.","severity":"warn"}]}',
    );
    expect(result.contentDigest).toMatch(/^[a-f0-9]{64}$/);
  });

  test("does not let an undefined v1 check field alter a digest", () => {
    const withoutCheck = canonicalizePractice(layeredDesignPractice);
    const withCheck = canonicalizePractice({
      ...layeredDesignPractice,
      anti_patterns: layeredDesignPractice.anti_patterns?.map((antiPattern) => ({
        ...antiPattern,
        check: "future-rule",
      })),
    });
    expect(withCheck.contentDigest).toBe(withoutCheck.contentDigest);
  });

  test("returns the normalized canonical snapshot used by storage and retrieval", () => {
    const result = canonicalizePractice({
      ...layeredDesignPractice,
      severity: undefined,
      body: "line one\r\nline two",
      anti_patterns: layeredDesignPractice.anti_patterns?.map((antiPattern) => ({
        ...antiPattern,
        severity: undefined,
        check: "reserved",
      })),
    });

    expect(result.practice.body).toBe("line one\nline two");
    expect(result.practice.severity).toBe("warn");
    expect(result.practice.anti_patterns?.[0]?.severity).toBe("warn");
    expect(result.practice.anti_patterns?.[0]).not.toHaveProperty("check");
  });

  test("preserves byte-identical contentDigest when triggers is absent or empty, and includes non-empty triggers", () => {
    const legacy = canonicalizePractice(layeredDesignPractice);
    const withEmptyObj = canonicalizePractice({ ...layeredDesignPractice, triggers: {} });
    const withEmptyArrays = canonicalizePractice({
      ...layeredDesignPractice,
      triggers: { events: [], paths: [] },
    });
    expect(withEmptyObj.canonicalContent).toBe(legacy.canonicalContent);
    expect(withEmptyObj.contentDigest).toBe(legacy.contentDigest);
    expect(withEmptyArrays.canonicalContent).toBe(legacy.canonicalContent);
    expect(withEmptyArrays.contentDigest).toBe(legacy.contentDigest);
    expect(legacy.practice).not.toHaveProperty("triggers");

    const withTriggers = canonicalizePractice({
      ...layeredDesignPractice,
      triggers: {
        events: ["before_commit", "before_commit"],
        paths: ["migrations/**"],
      },
    });
    expect(withTriggers.contentDigest).not.toBe(legacy.contentDigest);
    expect(withTriggers.practice.triggers).toEqual({
      events: ["before_commit"],
      paths: ["migrations/**"],
    });
  });
});
