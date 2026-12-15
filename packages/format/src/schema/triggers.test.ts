import { describe, expect, test } from "bun:test";

import {
  MAX_TRIGGER_PATH_LENGTH,
  MAX_TRIGGER_PATHS_PER_PRACTICE,
  PracticeSchema,
  PracticeTriggersSchema,
  normalizePracticeTriggers,
} from "./index";

describe("PracticeTriggersSchema", () => {
  test("accepts valid events, relative POSIX paths, and optional delivery preference", () => {
    const parsed = PracticeTriggersSchema.parse({
      delivery: "inject",
      events: ["before_commit", "before_delivery", "before_push"],
      paths: ["migrations/**", "prisma/migrations/*.sql", ".github/workflows/*.yml"],
    });
    expect(parsed).toEqual({
      delivery: "inject",
      events: ["before_commit", "before_delivery", "before_push"],
      paths: ["migrations/**", "prisma/migrations/*.sql", ".github/workflows/*.yml"],
    });
    expect(PracticeTriggersSchema.parse({ delivery: "hint", events: ["before_commit"] })).toEqual({
      delivery: "hint",
      events: ["before_commit"],
    });
  });

  test("tolerates empty triggers object and empty arrays cleanly", () => {
    expect(PracticeTriggersSchema.safeParse({}).success).toBe(true);
    expect(PracticeTriggersSchema.safeParse({ events: [] }).success).toBe(true);
    expect(PracticeTriggersSchema.safeParse({ paths: [] }).success).toBe(true);
    expect(PracticeTriggersSchema.safeParse({ events: [], paths: [] }).success).toBe(true);

    expect(normalizePracticeTriggers(undefined)).toBeUndefined();
    expect(normalizePracticeTriggers({})).toBeUndefined();
    expect(normalizePracticeTriggers({ events: [], paths: [] })).toBeUndefined();
    expect(normalizePracticeTriggers({ delivery: "inject" })).toBeUndefined();
    expect(
      normalizePracticeTriggers({
        delivery: "hint",
        events: ["before_commit", "before_commit", "before_push"],
        paths: [],
      }),
    ).toEqual({
      delivery: "hint",
      events: ["before_commit", "before_push"],
    });
    expect(
      normalizePracticeTriggers({
        paths: ["src/auth/**", "src/auth/**", "migrations/*.sql"],
      }),
    ).toEqual({
      paths: ["src/auth/**", "migrations/*.sql"],
    });
  });

  test("rejects unknown trigger fields, unknown events, and unsupported delivery modes", () => {
    expect(PracticeTriggersSchema.safeParse({ events: ["before_merge"] }).success).toBe(false);
    expect(PracticeTriggersSchema.safeParse({ mode: "gate" }).success).toBe(false);
    expect(
      PracticeTriggersSchema.safeParse({ delivery: "gate", events: ["before_commit"] }).success,
    ).toBe(false);
  });

  test("rejects unsafe or non-relative trigger paths", () => {
    const invalidPaths = [
      "",
      "   ",
      "/etc/passwd",
      "../outside/**",
      "src/../secret.ts",
      "./migrations/**",
      "src/./auth/**",
      "src//auth/**",
      "src/auth/",
      "src\\auth\\**",
      "C:/project/src/**",
      "c:relative/file.ts",
      "src/bad\0path.ts",
      "src/bad\npath.ts",
      "a".repeat(MAX_TRIGGER_PATH_LENGTH + 1),
    ];
    for (const bad of invalidPaths) {
      expect(PracticeTriggersSchema.safeParse({ paths: [bad] }).success).toBe(false);
    }

    const tooMany = Array.from(
      { length: MAX_TRIGGER_PATHS_PER_PRACTICE + 1 },
      (_, i) => `dir${i}/**`,
    );
    expect(PracticeTriggersSchema.safeParse({ paths: tooMany }).success).toBe(false);
  });

  test("integrates optionally into PracticeSchema without changing legacy Practices", () => {
    const base = {
      id: "pack.topic.rule",
      title: "Rule",
      stage: "review",
      tech_stack: ["typescript"],
      applies_when: "When reviewing commits before pushing.",
    };
    const legacy = PracticeSchema.parse(base);
    expect(legacy.triggers).toBeUndefined();

    const withTriggers = PracticeSchema.parse({
      ...base,
      triggers: { events: ["before_commit"], paths: ["src/auth/**"] },
    });
    expect(withTriggers.triggers).toEqual({
      events: ["before_commit"],
      paths: ["src/auth/**"],
    });
  });
});
