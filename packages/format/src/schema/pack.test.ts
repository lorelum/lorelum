import { describe, expect, test } from "bun:test";

import { PackSchema } from "./pack";

describe("PackSchema", () => {
  test.each(["con", "prn", "aux", "nul", "com1", "com9", "lpt1", "lpt9"])(
    "rejects reserved name %s",
    (name) => {
      expect(PackSchema.safeParse({ name, version: "1.0.0" }).success).toBe(false);
    },
  );

  test.each(["con-tools", "com10", "com0", "lpt10", "p-tools"])(
    "admits portable name %s",
    (name) => {
      expect(PackSchema.safeParse({ name, version: "1.0.0" }).success).toBe(true);
    },
  );

  test("accepts a minimal pack (name + version)", () => {
    const r = PackSchema.safeParse({ name: "react-fullstack", version: "0.1.0" });
    expect(r.success).toBe(true);
  });

  test("accepts a full pack", () => {
    const r = PackSchema.safeParse({
      name: "react-fullstack",
      version: "1.2.3-beta.1",
      description: "React fullstack pack",
      author: { name: "Lorelum" },
      license: "CC-BY-4.0",
      applies_to: ["react"],
      depends_on: ["core"],
    });
    expect(r.success).toBe(true);
  });

  test("rejects missing name", () => {
    expect(PackSchema.safeParse({ version: "0.1.0" }).success).toBe(false);
  });

  test("rejects missing version", () => {
    expect(PackSchema.safeParse({ name: "react-fullstack" }).success).toBe(false);
  });

  test("rejects non-kebab name", () => {
    expect(PackSchema.safeParse({ name: "React_Fullstack", version: "0.1.0" }).success).toBe(false);
  });

  test("rejects non-semver version", () => {
    expect(PackSchema.safeParse({ name: "react-fullstack", version: "1.2" }).success).toBe(false);
  });
});
