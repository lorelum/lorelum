import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkCommitAttribution,
  checkControlledContent,
  checkLicenseIntegrity,
  checkPullRequestMetadata,
  checkTrackedPaths,
  readEventContext,
  runNoClaudeGate,
} from "./check-no-claude.ts";

describe("No-Claude CI gate", () => {
  test("blocks Anthropic/Claude commit authors, trailers, and natural-language AI attribution", () => {
    const violations = checkCommitAttribution([
      {
        sha: "1111111",
        authorName: "Developer",
        authorEmail: "dev@example.com",
        committerName: "Developer",
        committerEmail: "dev@example.com",
        message: "feat: add feature\n\nCo-Authored-By: Claude Sonnet <noreply@anthropic.com>\n",
      },
      {
        sha: "2222222",
        authorName: "ClaudeBot",
        authorEmail: "bot@anthropic.com",
        committerName: "Developer",
        committerEmail: "dev@example.com",
        message: "chore: automated update\n",
      },
      {
        sha: "3333333",
        authorName: "Developer",
        authorEmail: "dev@example.com",
        committerName: "Developer",
        committerEmail: "dev@example.com",
        message: "feat: refactor parser\n\nAI-assisted by Claude\n",
      },
      {
        sha: "4444444",
        authorName: "Developer",
        authorEmail: "dev@example.com",
        committerName: "Developer",
        committerEmail: "dev@example.com",
        message: "chore(hosts)!: remove Claude Code host integration\n",
      },
    ]);

    expect(violations.some((v) => v.location === "1111111" && v.category === "commit-attribution")).toBe(
      true,
    );
    expect(violations.some((v) => v.location === "2222222" && v.category === "commit-attribution")).toBe(
      true,
    );
    expect(violations.some((v) => v.location === "3333333" && v.category === "commit-attribution")).toBe(
      true,
    );
    expect(violations.some((v) => v.location === "4444444")).toBe(false);
  });

  test("blocks Claude/Anthropic PR declarations while allowing governance descriptions and HTML template comments", () => {
    const blocked = checkPullRequestMetadata({
      title: "feat: implement change",
      body: "<!-- Contributions authored or assisted by Anthropic / Claude models are not accepted under this repository's Apache 2.0-NC policy. -->\nHarness: Claude Code / Sonnet",
    });
    expect(blocked).toHaveLength(1);
    expect(blocked[0]?.category).toBe("pr-metadata");

    const blockedCombined = checkPullRequestMetadata({
      title: "feat: remove Claude helper",
      body: "Removed old code; assisted by Claude Code",
    });
    expect(blockedCombined).toHaveLength(1);

    const allowedGovernance = checkPullRequestMetadata({
      title: "chore(hosts)!: remove Claude Code host integration and block Anthropic crawlers",
      body: [
        "<!-- Contributions authored or assisted by Anthropic / Claude models are not accepted under this repository's Apache 2.0-NC policy. -->",
        "- **Forbidden paths:** Rejects tracked paths matching `claude|anthropic` outside `openspec/changes/`.",
        "- **Controlled content guard:** Scans non-binary tracked files against `claude|anthropic` (catching identifiers such as `ANTHROPIC_API_KEY` and `ClaudeProvider`).",
        "Updated scripts/ci/check-no-claude.ts with Codex.",
      ].join("\n"),
    });
    expect(allowedGovernance).toEqual([]);

    const blockedDisguisedDeclaration = checkPullRequestMetadata({
      body: "Rejects invalid paths; generated with Claude Code",
    });
    expect(blockedDisguisedDeclaration).toHaveLength(1);
    expect(blockedDisguisedDeclaration[0]?.category).toBe("pr-metadata");
  });

  test("blocks forbidden paths while allowing governance scripts and openspec/changes history", () => {
    const violations = checkTrackedPaths([
      ".claude-plugin/marketplace.json",
      "plugins/claude/lorelum/README.md",
      "CLAUDE.md",
      "packages/cli/src/hook/claude.ts",
      "packages/cli/src/anthropic-adapter.ts",
      "scripts/ci/check-no-claude.ts",
      "scripts/ci/check-no-claude.test.ts",
      "openspec/changes/remove-claude-host/proposal.md",
      "packages/cli/src/main.ts",
    ]);

    expect(violations.map((v) => v.location)).toEqual([
      ".claude-plugin/marketplace.json",
      "plugins/claude/lorelum/README.md",
      "CLAUDE.md",
      "packages/cli/src/hook/claude.ts",
      "packages/cli/src/anthropic-adapter.ts",
    ]);
  });

  test("blocks prohibited identifiers outside exact allowlist and prevents smuggled template examples", () => {
    const violations = checkControlledContent([
      { path: "LICENSE", content: "NO CLAUDE EXCLUSION\nAnthropic, PBC" },
      { path: "plugins/omp/lorelum/LICENSE", content: "NO CLAUDE EXCLUSION\nAnthropic, PBC" },
      { path: "apps/site/src/routes/robots[.]txt.ts", content: 'const bot = "ClaudeBot";' },
      {
        path: ".github/workflows/ci.yml",
        content: "      - name: No-Claude gate\n        run: bun scripts/ci/check-no-claude.ts\n",
      },
      {
        path: ".github/PULL_REQUEST_TEMPLATE.md",
        content:
          "<!-- Name the Harness, e.g. Codex. Contributions authored or assisted by Anthropic / Claude models are not accepted under this repository's Apache 2.0-NC policy. -->\n",
      },
      {
        path: ".github/PULL_REQUEST_TEMPLATE.md",
        content:
          "<!-- e.g. Claude Code / <model>. Contributions authored or assisted by Anthropic / Claude models are not accepted under this repository's Apache 2.0-NC policy. -->\n",
      },
      { path: "README.md", content: "Licensed under Apache 2.0-NC (source-available)." },
      { path: "packages/cli/src/provider.ts", content: "const key = process.env.ANTHROPIC_API_KEY;\nclass ClaudeProvider {}" },
      { path: ".github/workflows/ci.yml", content: "      - run: echo claude\n" },
    ]);

    expect(violations.map((v) => v.location)).toEqual([
      ".github/PULL_REQUEST_TEMPLATE.md:1",
      "packages/cli/src/provider.ts:1",
      "packages/cli/src/provider.ts:2",
      ".github/workflows/ci.yml:1",
    ]);
  });

  test("validates LICENSE integrity and rejects regressions or external tracking domains", () => {
    const validLicense = [
      "Apache 2.0-NC License",
      "SPDX-License-Identifier: LicenseRef-Apache-2.0-NC",
      "10. NO CLAUDE EXCLUSION AND RESERVATION OF RIGHTS.",
      '"Excluded Party" means Anthropic, PBC',
    ].join("\n");

    expect(checkLicenseIntegrity(validLicense, validLicense)).toEqual([]);

    const regressed = checkLicenseIntegrity("Apache License\nVersion 2.0");
    expect(regressed.length).toBeGreaterThanOrEqual(4);

    const tracked = checkLicenseIntegrity(
      `${validLicense}\nhttps://no-claude.com/verify`,
      validLicense,
    );
    expect(tracked.some((v) => v.detail.includes("no-claude.com"))).toBe(true);

    const driftedOmp = checkLicenseIntegrity(validLicense, "Apache License 2.0");
    expect(driftedOmp.some((v) => v.location === "plugins/omp/lorelum/LICENSE")).toBe(true);
  });

  test("parses pull_request and push GitHub event payloads into commit ranges", async () => {
    const dir = await mkdtemp(join(tmpdir(), "lorelum-no-claude-event-"));
    try {
      const base = "1111111111111111111111111111111111111111";
      const head = "2222222222222222222222222222222222222222";
      const prPath = join(dir, "pr.json");
      await writeFile(
        prPath,
        JSON.stringify({
          pull_request: {
            base: { sha: base },
            head: { sha: head },
            title: "feat: test",
            body: "Harness: Codex",
          },
        }),
      );
      expect(await readEventContext("pull_request", prPath)).toEqual({
        rangeArgs: [`${base}..${head}`],
        pr: { title: "feat: test", body: "Harness: Codex" },
      });

      const pushPath = join(dir, "push.json");
      await writeFile(pushPath, JSON.stringify({ before: base, after: head }));
      expect(await readEventContext("push", pushPath)).toEqual({
        rangeArgs: [`${base}..${head}`],
        pr: {},
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("passes on the current repository commits and exits non-zero when a PR event violates the gate", async () => {
    const violations = await runNoClaudeGate({ range: "HEAD~1..HEAD" });
    expect(violations).toEqual([]);

    const dir = await mkdtemp(join(tmpdir(), "lorelum-no-claude-cli-"));
    try {
      const eventPath = join(dir, "bad-pr.json");
      await writeFile(
        eventPath,
        JSON.stringify({
          pull_request: {
            title: "feat: test",
            body: "Harness: Claude Code / Sonnet",
          },
        }),
      );
      const proc = Bun.spawnSync(["bun", join(import.meta.dir, "check-no-claude.ts")], {
        env: {
          ...process.env,
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_EVENT_PATH: eventPath,
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(proc.exitCode).toBe(1);
      expect(new TextDecoder().decode(proc.stderr)).toContain("[pr-metadata]");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
