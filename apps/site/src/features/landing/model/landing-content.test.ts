import { describe, expect, test } from "bun:test";
import { getLandingI18n } from "../i18n/landing-i18n";
import { getLandingContent } from "./landing-content";

describe("landing-content bilingual parity and react-i18next contracts", () => {
  const en = getLandingContent("en");
  const zh = getLandingContent("zh");

  test("resolves isolated i18next instances per locale synchronously", () => {
    const zhI18n = getLandingI18n("zh");
    const enI18n = getLandingI18n("en");
    expect(zhI18n).not.toBe(enI18n);
    expect(zhI18n.t("hero.headlineLine1")).toBe("一套工程知识层，");
    expect(enI18n.t("hero.headlineLine1")).toBe("One Knowledge Layer.");
    expect(zhI18n.t("agentSection.hosts", { returnObjects: true })).toHaveLength(7);
    expect(enI18n.t("agentSection.hosts", { returnObjects: true })).toHaveLength(7);
  });

  test("keeps hero scenarios, cinema chapters, capabilities, hosts, and packs in lockstep", () => {
    expect(en.hero.scenarios.map((s) => s.id)).toEqual(zh.hero.scenarios.map((s) => s.id));
    expect(en.hero.chaosChips.map((c) => c.id)).toEqual(zh.hero.chaosChips.map((c) => c.id));
    expect(en.cinema.chapters.map((c) => c.id)).toEqual(zh.cinema.chapters.map((c) => c.id));
    expect(en.cinema.aperture.cards.map((c) => c.id)).toEqual(
      zh.cinema.aperture.cards.map((c) => c.id),
    );
    expect(en.agentSection.capabilities.map((c) => c.id)).toEqual(
      zh.agentSection.capabilities.map((c) => c.id),
    );
    expect(en.agentSection.hosts.map((h) => h.id)).toEqual(zh.agentSection.hosts.map((h) => h.id));
    expect(en.packs.items.map((p) => p.id)).toEqual(zh.packs.items.map((p) => p.id));
  });

  test("uses official full product names in canonical support priority order for all 7 native coding agents", () => {
    const expectedNames = [
      "Codex",
      "Oh-My-Pi",
      "Antigravity",
      "Claude Code",
      "Cursor",
      "WorkBuddy",
      "ZCode",
    ];
    expect(en.agentSection.hosts.map((h) => h.name)).toEqual(expectedNames);
    expect(zh.agentSection.hosts.map((h) => h.name)).toEqual(expectedNames);
    expect(en.trustedBy.companies.map((c) => c.id)).toEqual(
      zh.trustedBy.companies.map((c) => c.id),
    );
    expect(en.trustedBy.companies).toHaveLength(11);
  });

  test("every hero scenario references existing chaos source chips", () => {
    const chipIds = new Set(en.hero.chaosChips.map((c) => c.id));

    for (const locale of [en, zh]) {
      for (const scenario of locale.hero.scenarios) {
        expect(scenario.relatedChipIds.length).toBeGreaterThan(0);
        for (const chipId of scenario.relatedChipIds) {
          expect(chipIds.has(chipId)).toBe(true);
        }
      }
    }
  });
});
