import { describe, expect, test } from "bun:test";

import { DEFAULT_MAX_BYTES, renderPackCatalog } from "./pack-catalog.js";

const byteLength = (text: string) => Buffer.byteLength(text, "utf8");

describe("renderPackCatalog", () => {
  test("sorts, deduplicates, normalizes descriptions, and omits stack scope", () => {
    const output = renderPackCatalog([
      {
        name: "react-fullstack",
        description: "React\nengineering   practices.",
      },
      {
        name: "agentic-coding",
      },
      {
        name: "react-fullstack",
        description: "Duplicate entry ignored.",
      },
    ]);

    expect(output).toContain("Lorelum Installed Pack Catalog");
    expect(output.indexOf("- agentic-coding")).toBeLessThan(output.indexOf("- react-fullstack"));
    expect(output).toContain("- agentic-coding\n- react-fullstack: React engineering practices.");
    expect(output).not.toContain("Stack scope:");
    expect(output).not.toContain("Description:");
    expect(output).not.toContain("Pack root:");
    expect(output).not.toContain("0.1.0");
    expect(byteLength(output)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
  });

  test("renders an explicit empty state", () => {
    expect(renderPackCatalog([])).toContain(
      "No installed Knowledge Packs are currently available.",
    );
  });

  test("honors a tight byte budget", () => {
    const output = renderPackCatalog(
      [
        {
          name: "frontend",
          description: "x".repeat(500),
        },
      ],
      { maxBytes: 128 },
    );

    expect(byteLength(output)).toBeLessThanOrEqual(128);
  });

  test("preserves the pack name and truncated description for a single oversized pack", () => {
    const output = renderPackCatalog(
      [
        {
          name: "frontend-pack-name-that-must-remain-whole",
          description: "Start with `lore get frontend.entry`. " + "x".repeat(2_000),
        },
      ],
      { maxBytes: 512 },
    );

    expect(byteLength(output)).toBeLessThanOrEqual(512);
    expect(output).toContain("Catalog entries truncated.");
    expect(output).toContain("lore pack list --details");
    expect(output).toContain("- frontend-pack-name-that-must-remain-whole: Start with");
    expect(output).toContain("...");
    expect(output).not.toContain("Stack scope:");
    expect(output).not.toContain("Pack root:");
    expect(output).not.toContain("version");
  });

  test("renders ten official-scale packs completely under the default 20000-byte budget", () => {
    const packs = [
      {
        name: "agentic-coding",
        description: "Decision-focused practices for AI agents. ".repeat(34).trim(),
      },
      {
        name: "backend-engineering",
        description: "Cross-language backend engineering guidance. ".repeat(20).trim(),
      },
      {
        name: "code-review",
        description:
          "Start any review by running `lore get code-review.navigation.start-review` first. " +
          "Assess correctness and boundaries. ".repeat(10).trim(),
      },
      {
        name: "frontend-engineering",
        description: "Keep asynchronous UI results with their current owner.",
      },
      {
        name: "issue-pr-etiquette",
        description: "Practices for filing single-problem issues and verifiable pull requests.",
      },
      {
        name: "modern-web-guidance",
        description: "Decision-focused practices for modern web platform capabilities.",
      },
      {
        name: "pack-creator",
        description: "Practices for creating atomic, retrievable, reviewable Knowledge Packs.",
      },
      {
        name: "plain-language",
        description:
          "Explain who does what, why it matters, and what observable result changes. 讲清谁做什么、为什么、会带来什么变化。",
      },
      {
        name: "product-first-spec",
        description:
          "Before designing or coding a behavior-changing feature, run `lore get product-first-spec.planning.decide-spec-and-product-plan-gate` for gate triage and retrieval budget, and browse all 14 Practices with `lore pack list product-first-spec`.",
      },
      {
        name: "react-web-craft",
        description: "Practices for React web application design and rendering performance.",
      },
    ];

    const output = renderPackCatalog(packs);

    expect(DEFAULT_MAX_BYTES).toBe(20_000);
    expect(byteLength(output)).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
    expect(output).not.toContain("Catalog entries truncated.");
    expect(output).toContain(
      "- product-first-spec: Before designing or coding a behavior-changing feature, run `lore get product-first-spec.planning.decide-spec-and-product-plan-gate`",
    );
    expect(output).toContain(
      "- react-web-craft: Practices for React web application design and rendering performance.",
    );
  });

  test("truncates only oversized early packs instead of starving later packs", () => {
    const output = renderPackCatalog(
      [
        {
          name: "agentic-coding",
          description:
            "Start with `lore get agentic-coding.start`. " + "long guidance ".repeat(350),
        },
        {
          name: "backend-engineering",
          description: "Backend decision catalog. " + "backend detail ".repeat(300),
        },
        {
          name: "pack-creator",
          description: "Practices for authoring reviewable Knowledge Packs.",
        },
        {
          name: "product-first-spec",
          description:
            "Before designing or coding a behavior-changing feature, run `lore get product-first-spec.planning.decide-spec-and-product-plan-gate` for gate triage.",
        },
        {
          name: "react-web-craft",
          description: "Practices for React state, async data flow, and rendering.",
        },
      ],
      { maxBytes: 4_000 },
    );

    expect(byteLength(output)).toBeLessThanOrEqual(4_000);
    expect(output).toContain("Catalog entries truncated.");
    expect(output).toContain("- agentic-coding: Start with `lore get agentic-coding.start`.");
    expect(output).toContain("...");
    expect(output).toContain("- pack-creator: Practices for authoring reviewable Knowledge Packs.");
    expect(output).toContain(
      "- product-first-spec: Before designing or coding a behavior-changing feature, run `lore get product-first-spec.planning.decide-spec-and-product-plan-gate` for gate triage.",
    );
    expect(output).toContain(
      "- react-web-craft: Practices for React state, async data flow, and rendering.",
    );
  });

  test("splits description space fairly when every pack exceeds its fair share", () => {
    const packs = Array.from({ length: 6 }, (_, index) => ({
      name: `pack-${String.fromCharCode(97 + index)}`,
      description:
        `Run \`lore get pack-${index}.entry\` before changing code. ` +
        `Detailed explanation for pack ${index}. `.repeat(30),
    }));

    const output = renderPackCatalog(packs, { maxBytes: 1_500 });

    expect(byteLength(output)).toBeLessThanOrEqual(1_500);
    expect(output).toContain("Catalog entries truncated.");
    for (let index = 0; index < packs.length; index += 1) {
      expect(output).toContain(`- pack-${String.fromCharCode(97 + index)}: `);
      expect(output).toContain(`lore get pack-${index}.entry`);
    }
  });

  test("enforces UTF-8 byte limits fairly for multi-byte CJK and emoji descriptions", () => {
    const output = renderPackCatalog(
      [
        {
          name: "alpha-zh",
          description: "中文工程实践说明，覆盖架构边界、并发写入与事务一致性。".repeat(80),
        },
        {
          name: "beta-emoji",
          description: "🚀".repeat(500),
        },
        {
          name: "zeta-short",
          description: "简短中文摘要，应当完整保留。",
        },
      ],
      { maxBytes: 1_200 },
    );

    expect(byteLength(output)).toBeLessThanOrEqual(1_200);
    expect(output).toContain("Catalog entries truncated.");
    expect(output).toContain("- alpha-zh: 中文工程实践说明");
    expect(output).toContain("- beta-emoji: 🚀");
    expect(output).toContain("- zeta-short: 简短中文摘要，应当完整保留。");
    expect(output).not.toMatch(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    );
  });

  test("falls back to whole pack names when even names alone exceed the body budget", () => {
    const packs = Array.from({ length: 40 }, (_, index) => ({
      name: `very-long-pack-name-${String(index).padStart(2, "0")}`,
      description: "Description text.",
    }));

    const output = renderPackCatalog(packs, { maxBytes: 512 });

    expect(byteLength(output)).toBeLessThanOrEqual(512);
    expect(output).toContain("Catalog entries truncated.");
    expect(output).toContain("- very-long-pack-name-00");
    expect(output).not.toContain("- very-long-pack-name-39");
    for (const line of output.split("\n").filter((entry) => entry.startsWith("- "))) {
      expect(line).toMatch(/^- very-long-pack-name-\d{2}$/);
    }
  });
});
