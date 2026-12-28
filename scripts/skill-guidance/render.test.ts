import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { guidanceProfiles } from "./profiles.ts";
import { renderGuidance, type GuidanceSources } from "./render.ts";

const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));

async function readSources(): Promise<GuidanceSources> {
  const [skillTemplate, recovery] = await Promise.all([
    readFile(`${repositoryRoot}/scripts/skill-guidance/content/skill.md.tmpl`, "utf8"),
    readFile(`${repositoryRoot}/scripts/skill-guidance/content/recovery.md`, "utf8"),
  ]);
  return { skillTemplate, recovery };
}

function renderedTargets(sources: GuidanceSources) {
  return Object.entries(guidanceProfiles).map(
    ([target, profile]) => [target, renderGuidance(sources, profile)] as const,
  );
}

test("shared retrieval, resource, and recovery contracts are present for every profile", async () => {
  const targets = renderedTargets(await readSources());
  for (const [, rendered] of targets) {
    expect(rendered.skill.startsWith("---\nname: lorelum\n")).toBe(true);
    expect(rendered.skill).toContain("lore pack list --details");
    expect(rendered.skill).toContain("lore get <practice-id>");
    expect(rendered.skill).toMatch(
      /Read default `lore query` text directly instead of piping it through filters like `grep practiceId`/i,
    );
    expect(rendered.skill).not.toContain("query.textView");
    expect(rendered.skill).toMatch(
      /each `lore get <practice-id>` as its own standalone command and read the full Practice before applying it/i,
    );
    expect(rendered.skill).toMatch(
      /separate `lore get` tool calls \(in parallel where supported\)/i,
    );
    expect(rendered.skill).toMatch(
      /rather than chaining them in one shell command or combining with file dumps, diffs, or `lore pack list`/i,
    );
    expect(rendered.skill).toMatch(
      /never truncate `lore get` output with `head`, `tail`, or `sed`/i,
    );
    expect(rendered.skill).toContain(
      "skip `lore query` and `lore pack list --details` for that read",
    );
    expect(rendered.skill).toContain("lore query ");
    expect(rendered.skill).toMatch(/one focused `lore query` per distinct uncovered/i);
    expect(rendered.skill).toMatch(/Do not combine unrelated concerns into one broad query/i);
    expect(rendered.skill).toMatch(/Do not treat an upfront query as final/i);
    expect(rendered.skill).toMatch(/symptom-only prompts, inspect the target code first/i);
    expect(rendered.skill).toMatch(/reading code or diffs exposes a new task-relevant decision/i);
    expect(rendered.skill).toMatch(/focused follow-up `lore query`/i);
    expect(rendered.skill).toMatch(/do not split single-concern tasks/i);
    expect(rendered.skill).toMatch(
      /do not re-query during routine edits or test runs unless a new uncovered boundary appears/i,
    );
    expect(rendered.skill).not.toMatch(/run separate queries sequentially/i);
    const findStart = rendered.skill.indexOf("## Find and read guidance");
    const findEnd = rendered.skill.indexOf("## Use linked Pack resources");
    expect(findStart).toBeGreaterThan(-1);
    expect(findEnd).toBeGreaterThan(findStart);
    const findSection = rendered.skill.slice(findStart, findEnd);
    const exampleQueries = findSection.match(/^lore query "/gm) ?? [];
    expect(exampleQueries.length).toBeGreaterThanOrEqual(3);
    expect(rendered.skill).toContain("lore pack list <pack-name>");
    expect(rendered.skill).toContain(
      "Run documented commands (`lore query`, `lore get`, `lore pack list`) directly without checking `--help` first.",
    );
    expect(rendered.skill).toContain("the narrowest `lore <command> --help`");
    expect(rendered.skill).toContain("`packRoot`");
    expect(rendered.skill).toContain(
      "Read [recovery reference](references/semantic-query-recovery.md) only when",
    );
    expect(rendered.skill).toContain("never fall back to `--mode keyword` automatically");
    expect(rendered.skill).toContain(
      "offer a local feedback draft only if an original `traceId` is available",
    );
    expect(rendered.skill).toContain("Backend lease");
    expect(rendered.skill).not.toContain("lore backend lease acquire");

    expect(rendered.recovery).not.toContain("Read this reference only when");
    expect(rendered.recovery).toContain("lore logs --trace-id <traceId>");
    expect(rendered.recovery).toContain("missingEvidence");
    expect(rendered.recovery).toContain("externalReview");
    expect(rendered.recovery).toContain('state: "indexing"');
    expect(rendered.recovery).toContain("backend.operation-expired");
    expect(rendered.recovery).toContain("reinstalling the matching complete CLI build");
    expect(rendered.recovery).toContain("lore --debug <command>");
    expect(rendered.recovery).toContain("lore model status --json");
    expect(rendered.recovery).toContain("lore model load --json");
    expect(rendered.recovery).toContain("lore index build --json");
    expect(rendered.recovery).toContain("lore index rebuild --json");
    expect(rendered.recovery).toContain("lore index operation <operation-id> --json");
    expect(rendered.recovery).toContain("lore backend stop --if-idle");
    expect(rendered.recovery).toContain('state: "stopped"');
    expect(rendered.recovery).toContain("deferred");
    expect(rendered.recovery).toContain("lore backend start");
    expect(rendered.recovery).toContain("--mode keyword");
    expect(rendered.recovery).toContain(
      "lore feedback draft --trace-id <traceId> --kind <bug|improvement>",
    );
    expect(rendered.recovery).toContain("debug-records-not-found");
    expect(rendered.recovery).toContain("lore backend lease acquire");
    expect(rendered.recovery).toContain("lore backend lease renew <lease-id>");
    expect(rendered.recovery).toContain("lore backend lease release <lease-id>");
    expect(rendered.recovery).not.toContain("error.recovery");
  }
});

test("profiles match each host's real Catalog, command, and todo capabilities", async () => {
  const byTarget = new Map(renderedTargets(await readSources()));
  const generic = byTarget.get("generic")!;
  const agy = byTarget.get("agy")!;
  const codex = byTarget.get("codex")!;
  const cursor = byTarget.get("cursor")!;
  const workbuddy = byTarget.get("workbuddy")!;
  const zcode = byTarget.get("zcode")!;
  const omp = byTarget.get("omp")!;

  // Ordinary hosts and generic share one body and visible-Catalog rule
  const ordinaryBodies = [generic, codex, cursor, workbuddy, zcode].map((rendered) =>
    rendered.skill.replace(/^description: .*$/m, "description: <metadata>"),
  );
  expect(new Set(ordinaryBodies).size).toBe(1);

  // Catalog description advertised only where the host injects a Pack Catalog
  expect(generic.skill).not.toContain("Lorelum Pack Catalog");
  for (const host of [agy, codex, cursor, workbuddy, zcode, omp]) {
    expect(host.skill).toContain("Lorelum Pack Catalog");
  }

  // /lore command advertised only where the Plugin ships commands/lore.md
  for (const host of [cursor, workbuddy, zcode]) {
    expect(host.skill).toContain("via /lore.");
  }
  for (const host of [generic, agy, codex, omp]) {
    expect(host.skill).not.toContain("/lore");
  }

  // Subagent-managed Catalog rule shared by agy and omp
  for (const host of [agy, omp]) {
    expect(host.skill).toContain("In subagents, do not list Packs just because no Catalog");
  }
  for (const host of [generic, codex, cursor, workbuddy, zcode]) {
    expect(host.skill).not.toContain("In subagents");
  }

  // omp-only todo reminder protocol
  expect(omp.skill).toContain("lore reminder dismiss P2");
  expect(omp.skill).toContain("--todo P1");
  for (const host of [generic, agy, codex, cursor, workbuddy, zcode]) {
    expect(host.skill).not.toContain("--todo");
    expect(host.skill).not.toContain("lore reminder dismiss");
  }

  // Every target shares the exact same recovery reference
  const allRecoveries = [...byTarget.values()].map((rendered) => rendered.recovery);
  expect(new Set(allRecoveries).size).toBe(1);
});

test("a shared source change reaches every rendered target", async () => {
  const original = await readSources();
  const changedSources: GuidanceSources = {
    skillTemplate: original.skillTemplate.replace(
      "When the task needs guidance and no exact ID is known",
      "SHARED-SOURCE-CHANGE When the task needs guidance and no exact ID is known",
    ),
    recovery: original.recovery.replace("missingEvidence", "sharedMissingEvidence"),
  };

  const targets = renderedTargets(changedSources);
  expect(targets.length).toBe(Object.keys(guidanceProfiles).length);
  for (const [, rendered] of targets) {
    expect(rendered.skill).toContain(
      "SHARED-SOURCE-CHANGE When the task needs guidance and no exact ID is known",
    );
    expect(rendered.recovery).toContain("sharedMissingEvidence");
  }
});

test("template rejects missing, duplicated, and unknown fixed slots", async () => {
  const sources = await readSources();
  const profile = guidanceProfiles.generic;

  expect(() =>
    renderGuidance(
      {
        ...sources,
        skillTemplate: sources.skillTemplate.replace("{{description}}", ""),
      },
      profile,
    ),
  ).toThrow("exactly one {{description}} slot");
  expect(() =>
    renderGuidance(
      {
        ...sources,
        skillTemplate: sources.skillTemplate.replace(
          "{{description}}",
          "{{description}} {{description}}",
        ),
      },
      profile,
    ),
  ).toThrow("exactly one {{description}} slot");
  expect(() =>
    renderGuidance(
      {
        ...sources,
        skillTemplate: `${sources.skillTemplate}\n{{futureSlot}}`,
      },
      profile,
    ),
  ).toThrow("unknown slot: {{futureSlot}}");
});

test("rendering is deterministic, LF-normalized, and independent of checkout paths", async () => {
  const sources = await readSources();
  const noisySources = {
    skillTemplate: `${sources.skillTemplate.replace(/\n/g, "\r\n")}\r\n\r\n`,
    recovery: `${sources.recovery.replace(/\n/g, "\r\n")}\r\n\r\n`,
  };
  const first = renderGuidance(noisySources, guidanceProfiles.generic);
  const second = renderGuidance(noisySources, guidanceProfiles.generic);

  expect(first).toEqual(second);
  for (const content of [first.skill, first.recovery]) {
    expect(content).not.toMatch(/\r/);
    expect(content.endsWith("\n")).toBe(true);
    expect(content.endsWith("\n\n")).toBe(false);
    expect(content).not.toContain(repositoryRoot);
    expect(content).not.toMatch(/\/(?:Users|home)\//);
  }
});
