import { describe, expect, test } from "bun:test";

import { DEFAULT_MAX_BYTES, DEFAULT_MAX_CHARACTERS, renderPackCatalog } from "./pack-catalog.js";

describe("renderPackCatalog", () => {
  test("sorts, deduplicates, and normalizes summaries", () => {
    const output = renderPackCatalog([
      {
        name: "react-fullstack",
        appliesTo: ["react", "typescript"],
        description: "React\nengineering   practices.",
      },
      {
        name: "agentic-coding",
        appliesTo: ["agentic-coding"],
      },
      {
        name: "react-fullstack",
        appliesTo: [],
      },
    ]);

    expect(output).toContain("Lorelum Installed Pack Catalog");
    expect(output.indexOf("agentic-coding")).toBeLessThan(output.indexOf("react-fullstack"));
    expect(output).toContain("Stack scope: react, typescript");
    expect(output).toContain("Description: React engineering practices.");
    expect(output).not.toContain("Pack root:");
    expect(output).not.toContain("0.1.0");
    expect(output.length).toBeLessThanOrEqual(DEFAULT_MAX_CHARACTERS);
  });

  test("renders an explicit empty state", () => {
    expect(renderPackCatalog([])).toContain(
      "No installed Knowledge Packs are currently available.",
    );
  });

  test("honors the context budget", () => {
    const output = renderPackCatalog(
      [
        {
          name: "frontend",
          appliesTo: [],
          description: "x".repeat(500),
        },
      ],
      { maxCharacters: 128 },
    );

    expect(output.length).toBeLessThanOrEqual(128);
  });

  test("preserves stack scope and truncated description for a single oversized pack", () => {
    const output = renderPackCatalog(
      [
        {
          name: "frontend-pack-name-that-must-remain-whole",
          appliesTo: ["typescript"],
          description: "Start with `lore get frontend.entry`. " + "x".repeat(2_000),
        },
      ],
      { maxCharacters: 512 },
    );

    expect(output.length).toBeLessThanOrEqual(512);
    expect(output).toContain("Catalog entries truncated.");
    expect(output).toContain("lore pack list --details");
    expect(output).toContain("- frontend-pack-name-that-must-remain-whole");
    expect(output).toContain("  Stack scope: typescript");
    expect(output).toContain("  Description: Start with");
    expect(output).toContain("...");
    expect(output).not.toContain("Pack root:");
    expect(output).not.toContain("version");
  });

  test("renders ten official-scale packs completely under the default 8000-character budget", () => {
    const packs = [
      {
        name: "agentic-coding",
        appliesTo: ["agentic-coding"],
        description: "Decision-focused practices for AI agents. ".repeat(34).trim(),
      },
      {
        name: "backend-engineering",
        appliesTo: ["backend"],
        description: "Cross-language backend engineering guidance. ".repeat(20).trim(),
      },
      {
        name: "code-review",
        appliesTo: ["code-review"],
        description:
          "Start any review by running `lore get code-review.navigation.start-review` first. " +
          "Assess correctness and boundaries. ".repeat(10).trim(),
      },
      {
        name: "frontend-engineering",
        appliesTo: ["ui"],
        description: "Keep asynchronous UI results with their current owner.",
      },
      {
        name: "issue-pr-etiquette",
        appliesTo: ["github-contribution"],
        description: "Practices for filing single-problem issues and verifiable pull requests.",
      },
      {
        name: "modern-web-guidance",
        appliesTo: ["web"],
        description: "Decision-focused practices for modern web platform capabilities.",
      },
      {
        name: "pack-creator",
        appliesTo: ["lorelum-pack-authoring"],
        description: "Practices for creating atomic, retrievable, reviewable Knowledge Packs.",
      },
      {
        name: "plain-language",
        appliesTo: ["plain-language"],
        description: "Explain who does what, why it matters, and what observable result changes.",
      },
      {
        name: "product-first-spec",
        appliesTo: ["spec-driven-development"],
        description:
          "Before designing or coding a behavior-changing feature, run `lore get product-first-spec.planning.decide-spec-and-product-plan-gate` for gate triage and retrieval budget, and browse all 14 Practices with `lore pack list product-first-spec`.",
      },
      {
        name: "react-web-craft",
        appliesTo: ["react-web-craft"],
        description: "Practices for React web application design and rendering performance.",
      },
    ];

    const output = renderPackCatalog(packs);

    expect(DEFAULT_MAX_CHARACTERS).toBe(8_000);
    expect(output.length).toBeLessThanOrEqual(DEFAULT_MAX_CHARACTERS);
    expect(output).not.toContain("Catalog entries truncated.");
    expect(output).toContain("- product-first-spec");
    expect(output).toContain("  Stack scope: spec-driven-development");
    expect(output).toContain(
      "lore get product-first-spec.planning.decide-spec-and-product-plan-gate",
    );
    expect(output).toContain("- react-web-craft");
    expect(output).toContain("  Stack scope: react-web-craft");
  });

  test("truncates only oversized early packs instead of starving later packs", () => {
    const output = renderPackCatalog(
      [
        {
          name: "agentic-coding",
          appliesTo: ["agentic-coding"],
          description:
            "Start with `lore get agentic-coding.start`. " + "long guidance ".repeat(350),
        },
        {
          name: "backend-engineering",
          appliesTo: ["backend"],
          description: "Backend decision catalog. " + "backend detail ".repeat(300),
        },
        {
          name: "pack-creator",
          appliesTo: ["lorelum-pack-authoring"],
          description: "Practices for authoring reviewable Knowledge Packs.",
        },
        {
          name: "product-first-spec",
          appliesTo: ["spec-driven-development"],
          description:
            "Before designing or coding a behavior-changing feature, run `lore get product-first-spec.planning.decide-spec-and-product-plan-gate` for gate triage.",
        },
        {
          name: "react-web-craft",
          appliesTo: ["react-web-craft"],
          description: "Practices for React state, async data flow, and rendering.",
        },
      ],
      { maxCharacters: 4_000 },
    );

    expect(output.length).toBeLessThanOrEqual(4_000);
    expect(output).toContain("Catalog entries truncated.");
    expect(output).toContain("  Description: Start with `lore get agentic-coding.start`.");
    expect(output).toContain("...");
    expect(output).toContain(
      "- pack-creator\n  Stack scope: lorelum-pack-authoring\n  Description: Practices for authoring reviewable Knowledge Packs.",
    );
    expect(output).toContain(
      "- product-first-spec\n  Stack scope: spec-driven-development\n  Description: Before designing or coding a behavior-changing feature, run `lore get product-first-spec.planning.decide-spec-and-product-plan-gate` for gate triage.",
    );
    expect(output).toContain(
      "- react-web-craft\n  Stack scope: react-web-craft\n  Description: Practices for React state, async data flow, and rendering.",
    );
  });

  test("splits summary space fairly when every pack exceeds its fair share", () => {
    const packs = Array.from({ length: 6 }, (_, index) => ({
      name: `pack-${String.fromCharCode(97 + index)}`,
      appliesTo: [`scope-${index}`],
      description:
        `Run \`lore get pack-${index}.entry\` before changing code. ` +
        `Detailed explanation for pack ${index}. `.repeat(30),
    }));

    const output = renderPackCatalog(packs, { maxCharacters: 1_500 });

    expect(output.length).toBeLessThanOrEqual(1_500);
    expect(output).toContain("Catalog entries truncated.");
    for (let index = 0; index < packs.length; index += 1) {
      expect(output).toContain(`- pack-${String.fromCharCode(97 + index)}`);
      expect(output).toContain(`  Stack scope: scope-${index}`);
      expect(output).toContain(`lore get pack-${index}.entry`);
    }
  });

  test("prevents an oversized stack scope from crowding out the description", () => {
    const output = renderPackCatalog(
      [
        {
          name: "polyglot-pack",
          appliesTo: Array.from({ length: 40 }, (_, index) => `framework-${index}`),
          description:
            "Start with `lore get polyglot-pack.entry` before editing. " +
            "Additional context. ".repeat(20),
        },
      ],
      { maxCharacters: 650 },
    );

    expect(output.length).toBeLessThanOrEqual(650);
    expect(output).toContain("  Stack scope: framework-0");
    expect(output).toContain("  Description: Start with `lore get polyglot-pack.entry`");
  });

  test("falls back to whole pack names when even names alone exceed the body budget", () => {
    const packs = Array.from({ length: 40 }, (_, index) => ({
      name: `very-long-pack-name-${String(index).padStart(2, "0")}`,
      appliesTo: ["scope"],
      description: "Description text.",
    }));

    const output = renderPackCatalog(packs, { maxCharacters: 512 });

    expect(output.length).toBeLessThanOrEqual(512);
    expect(output).toContain("Catalog entries truncated.");
    expect(output).toContain("- very-long-pack-name-00");
    expect(output).not.toContain("- very-long-pack-name-39");
    for (const line of output.split("\n").filter((entry) => entry.startsWith("- "))) {
      expect(line).toMatch(/^- very-long-pack-name-\d{2}$/);
    }
  });

  test("does not split UTF-16 surrogate pairs when truncating descriptions", () => {
    const output = renderPackCatalog(
      [
        {
          name: "emoji-pack",
          appliesTo: [],
          description: "🚀".repeat(500),
        },
      ],
      { maxCharacters: 451 },
    );

    expect(output.length).toBeLessThanOrEqual(451);
    expect(output).not.toMatch(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    );
    expect(output).toContain("...");
  });

  test("enforces the default UTF-8 byte cap for multibyte CJK catalogs so Codex does not spill", () => {
    const output = renderPackCatalog([
      {
        name: "a-cjk-heavy",
        appliesTo: ["zh"],
        description: "中文规范入口 `lore get a-cjk-heavy.start`。" + "中文详细说明".repeat(1_500),
      },
      {
        name: "z-product-first-spec",
        appliesTo: ["spec-driven-development"],
        description:
          "Run `lore get product-first-spec.planning.decide-spec-and-product-plan-gate` first.",
      },
    ]);

    expect(output.length).toBeLessThanOrEqual(DEFAULT_MAX_CHARACTERS);
    expect(Buffer.byteLength(output, "utf8")).toBeLessThanOrEqual(DEFAULT_MAX_BYTES);
    expect(output).toContain("Catalog entries truncated.");
    expect(output).toContain("lore get a-cjk-heavy.start");
    expect(output).toContain(
      "lore get product-first-spec.planning.decide-spec-and-product-plan-gate",
    );
  });

  test("keeps short descriptions visible across uniform packs under tight per-pack quotas", () => {
    for (const count of [122, 125, 130]) {
      const packs = Array.from({ length: count }, (_, index) => ({
        name: `p${100 + index}`,
        appliesTo: ["frontend", "backend", "typescript", "javascript"],
        description: "React only",
      }));

      const output = renderPackCatalog(packs);

      expect(output.length).toBeLessThanOrEqual(DEFAULT_MAX_CHARACTERS);
      const descriptionCount = output.match(/  Description: React only/g)?.length ?? 0;
      expect(descriptionCount).toBe(count);
    }
  });

  test("skips an oversized pack name instead of dropping later fitting pack names", () => {
    const output = renderPackCatalog([
      {
        name: "a".repeat(9_000),
        appliesTo: ["ts"],
        description: "ok",
      },
      {
        name: "b-fitting-pack",
        appliesTo: ["ts"],
        description: "ok",
      },
    ]);

    expect(output.length).toBeLessThanOrEqual(DEFAULT_MAX_CHARACTERS);
    expect(output).toContain("Catalog entries truncated.");
    expect(output).toContain("- b-fitting-pack");
    expect(output).not.toContain("- aaaa");
  });

  test("preserves the complete refresh command at the minimum 64-character budget", () => {
    const output = renderPackCatalog(
      [
        {
          name: "frontend",
          appliesTo: ["ts"],
          description: "x".repeat(500),
        },
      ],
      { maxCharacters: 64 },
    );

    expect(output.length).toBeLessThanOrEqual(64);
    expect(output).toContain("lore pack list --details");
  });
});
