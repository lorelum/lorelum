import { describe, expect, test } from "bun:test";

import type {
  EffectivePractice,
  InstalledPackDetails,
  InstalledPackSummary,
} from "../local-store/index.js";
import { retrievePackDetails, retrievePackPractices, retrievePacks } from "./retrieve.js";

function effectivePractice(
  id: string,
  packNames: readonly string[],
  overrides: Partial<EffectivePractice["practice"]> = {},
): EffectivePractice {
  const practice: EffectivePractice["practice"] = {
    id,
    title: `Practice ${id}`,
    stage: "test",
    tech_stack: ["typescript"],
    applies_when: "testing list retrieval",
    severity: "warn",
    body: `Guidance for ${id}.`,
    anti_patterns: [],
    ...overrides,
  };
  const contentDigest = `${id}-digest`;
  return {
    practiceId: id,
    contentDigest,
    canonicalContent: id,
    practice,
    sources: packNames.map((packName) => ({
      packName,
      practiceId: id,
      contentDigest,
      sourcePath: `practices/${packName}/${id}.md`,
      canonicalPractice: { practice, canonicalContent: id, contentDigest },
    })),
  };
}

const packs: readonly InstalledPackSummary[] = [
  { name: "zeta", version: "0.2.0", packRoot: "/packs/zeta" },
  { name: "alpha", version: "0.1.0", packRoot: "/packs/alpha" },
  { name: "empty-pack", version: "0.3.0", packRoot: "/packs/empty-pack" },
];

const packDetails: readonly InstalledPackDetails[] = [
  {
    name: "zeta",
    version: "0.2.0",
    packRoot: "/packs/zeta",
    description: "Zeta guidance",
    applies_to: ["typescript"],
    updateSource: { kind: "remote", locator: "official" },
  },
  { name: "alpha", version: "0.1.0", packRoot: "/packs/alpha" },
];

describe("retrievePacks", () => {
  test("counts Practices by source claim and sorts Packs by name", () => {
    const packsWithExtras = [
      {
        name: "zeta",
        version: "0.2.0",
        packRoot: "/packs/zeta",
        storageKey: "p-zeta",
        updateSource: { kind: "directory" },
      },
      {
        name: "alpha",
        version: "0.1.0",
        packRoot: "/packs/alpha",
        storageKey: "p-alpha",
      },
      {
        name: "empty-pack",
        version: "0.3.0",
        packRoot: "/packs/empty-pack",
        storageKey: "p-empty-pack",
      },
    ] as unknown as readonly InstalledPackSummary[];

    const result = retrievePacks({
      packs: packsWithExtras,
      effectivePractices: [
        effectivePractice("react.state", ["alpha"]),
        effectivePractice("react.api", ["zeta", "alpha", "zeta"]),
        effectivePractice("react.design", ["zeta"]),
      ],
    });

    expect(result.packs).toEqual([
      { name: "alpha", version: "0.1.0", packRoot: "/packs/alpha", practiceCount: 2 },
      {
        name: "empty-pack",
        version: "0.3.0",
        packRoot: "/packs/empty-pack",
        practiceCount: 0,
      },
      { name: "zeta", version: "0.2.0", packRoot: "/packs/zeta", practiceCount: 2 },
    ]);
    expect(Object.isFrozen(result.packs)).toBe(true);
    expect("storageKey" in result.packs[0]!).toBe(false);
  });
});

describe("retrievePackDetails", () => {
  test("projects and sorts Pack metadata while preserving optional fields", () => {
    const result = retrievePackDetails({ packs: packDetails });

    expect(result).toEqual({
      packs: [
        { name: "alpha", version: "0.1.0", packRoot: "/packs/alpha" },
        {
          name: "zeta",
          version: "0.2.0",
          packRoot: "/packs/zeta",
          description: "Zeta guidance",
          applies_to: ["typescript"],
          updateSource: { kind: "remote", locator: "official" },
        },
      ],
    });
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.packs)).toBe(true);
    expect(Object.isFrozen(result.packs[0])).toBe(true);
    expect(Object.isFrozen(result.packs[1]?.applies_to)).toBe(true);
  });
});

describe("retrievePackPractices", () => {
  test("returns only Practices claimed by the selected Pack and sorts by id", () => {
    const result = retrievePackPractices({
      packName: "alpha",
      packs,
      effectivePractices: [
        effectivePractice("react.z-state", ["alpha"]),
        effectivePractice("react.a-api", ["alpha", "zeta"]),
        effectivePractice("react.other", ["zeta"]),
      ],
    });

    expect(result).toEqual({
      pack: { name: "alpha", version: "0.1.0", packRoot: "/packs/alpha" },
      practices: [
        {
          id: "react.a-api",
          title: "Practice react.a-api",
          applies_when: "testing list retrieval",
        },
        {
          id: "react.z-state",
          title: "Practice react.z-state",
          applies_when: "testing list retrieval",
        },
      ],
    });
    if (result === null) throw new Error("expected an installed Pack catalog");
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.pack)).toBe(true);
    expect(Object.isFrozen(result.practices)).toBe(true);
    expect(Object.isFrozen(result.practices[0])).toBe(true);

    const sharedInZeta = retrievePackPractices({
      packName: "zeta",
      packs,
      effectivePractices: [
        effectivePractice("react.z-state", ["alpha"]),
        effectivePractice("react.a-api", ["alpha", "zeta"]),
        effectivePractice("react.other", ["zeta"]),
      ],
    });
    expect(sharedInZeta?.practices.map((practice) => practice.id)).toEqual([
      "react.a-api",
      "react.other",
    ]);
  });

  test("returns a zero-Practice Pack as an empty catalog", () => {
    expect(
      retrievePackPractices({
        packName: "empty-pack",
        packs,
        effectivePractices: [effectivePractice("react.api", ["alpha"])],
      }),
    ).toEqual({
      pack: { name: "empty-pack", version: "0.3.0", packRoot: "/packs/empty-pack" },
      practices: [],
    });
  });

  test("returns null for an installed-list miss", () => {
    expect(
      retrievePackPractices({
        packName: "missing",
        packs,
        effectivePractices: [],
      }),
    ).toBeNull();
  });
});
