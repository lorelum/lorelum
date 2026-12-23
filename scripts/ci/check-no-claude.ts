import { readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";

const REPOSITORY_ROOT = resolve(import.meta.dir, "../..");
const SHA_PATTERN = /^[0-9a-f]{40}$/i;
const ZERO_SHA = "0000000000000000000000000000000000000000";

const PROHIBITED_TERM = /claude|anthropic/i;
const ATTRIBUTION_LINE =
  /^\s*(?:co-authored-by|signed-off-by|generated-by|generated-with|assisted-by|reviewed-by|authored-by)\s*:|\b(?:generated\s+(?:by|with)|(?:ai-)?assisted\s+by|authored\s+by|written\s+by|powered\s+by|using\s+(?:claude|anthropic))\b/i;
const PR_DECLARATION_HINT =
  /\b(?:harness|model|co-authored|generated\s+(?:by|with)|(?:ai-)?assisted|authored\s+by|written\s+by|used\s+(?:claude|anthropic)|with\s+(?:claude|anthropic))\b/i;
const GOVERNANCE_ACTION_LINE =
  /\b(?:remove[sd]?|removing|drop(?:s|ped)?|delete[sd]?|block(?:s|ed|ing)?|reject(?:s|ed|ing)?|forbid(?:s)?|ban(?:s|ned)?|disallow(?:s|ed)?|exclud(?:e[sd]?|ing)|prevent(?:s|ed|ing)?|scans?|catch(?:es|ing)?|no-claude|check-no-claude)\b/i;

const PR_TEMPLATE_POLICY_SENTENCE =
  "Contributions authored or assisted by Anthropic / Claude models are not accepted under this repository's Apache 2.0-NC policy.";

const FULL_CONTENT_ALLOWLIST: ReadonlySet<string> = new Set([
  "LICENSE",
  "plugins/omp/lorelum/LICENSE",
  "apps/site/src/routes/robots[.]txt.ts",
  "apps/site/src/routes/robots.test.ts",
  "scripts/ci/check-no-claude.ts",
  "scripts/ci/check-no-claude.test.ts",
]);

const PATH_NAME_ALLOWLIST: ReadonlySet<string> = new Set([
  "scripts/ci/check-no-claude.ts",
  "scripts/ci/check-no-claude.test.ts",
]);

const BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".pdf",
  ".zip",
  ".gz",
  ".tar",
  ".gguf",
  ".bin",
  ".wasm",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
]);

export type ViolationCategory =
  | "commit-attribution"
  | "pr-metadata"
  | "forbidden-path"
  | "forbidden-content"
  | "license-integrity";

export interface Violation {
  readonly category: ViolationCategory;
  readonly location: string;
  readonly detail: string;
}

export interface CommitRecord {
  readonly sha: string;
  readonly authorName: string;
  readonly authorEmail: string;
  readonly committerName: string;
  readonly committerEmail: string;
  readonly message: string;
}

export interface PullRequestMetadata {
  readonly title?: string;
  readonly body?: string;
}

export interface ControlledFile {
  readonly path: string;
  readonly content: string;
}

function normalizePath(path: string): string {
  return path.replaceAll("\\", "/");
}

function isOutsideControlledTree(path: string): boolean {
  return path.startsWith("openspec/changes/");
}

function stripHtmlComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, " ");
}

function isAllowedGovernanceLine(path: string, line: string): boolean {
  if (path === ".github/workflows/ci.yml") {
    return (
      /^\s*-\s+name:\s*No-Claude\b/.test(line) ||
      /^\s*run:\s*bun\s+scripts\/ci\/check-no-claude\.ts\s*$/.test(line)
    );
  }
  if (path === ".github/PULL_REQUEST_TEMPLATE.md") {
    if (!line.includes(PR_TEMPLATE_POLICY_SENTENCE)) return false;
    const remainder = line.replace(PR_TEMPLATE_POLICY_SENTENCE, "");
    return !PROHIBITED_TERM.test(remainder);
  }
  return false;
}

export function checkCommitAttribution(commits: readonly CommitRecord[]): Violation[] {
  const violations: Violation[] = [];
  for (const commit of commits) {
    const identityFields: readonly [string, string][] = [
      ["authorName", commit.authorName],
      ["authorEmail", commit.authorEmail],
      ["committerName", commit.committerName],
      ["committerEmail", commit.committerEmail],
    ];
    for (const [field, value] of identityFields) {
      if (PROHIBITED_TERM.test(value)) {
        violations.push({
          category: "commit-attribution",
          location: commit.sha,
          detail: `${field} contains prohibited Anthropic/Claude attribution: ${value}`,
        });
      }
    }

    for (const line of commit.message.split(/\r?\n/)) {
      if (ATTRIBUTION_LINE.test(line) && PROHIBITED_TERM.test(line)) {
        violations.push({
          category: "commit-attribution",
          location: commit.sha,
          detail: `commit attribution references Anthropic/Claude: ${line.trim()}`,
        });
      }
    }
  }
  return violations;
}

export function checkPullRequestMetadata(metadata: PullRequestMetadata): Violation[] {
  const violations: Violation[] = [];
  const checkField = (label: string, raw: string | undefined): void => {
    if (!raw) return;
    const cleaned = stripHtmlComments(raw);
    for (const line of cleaned.split(/\r?\n/)) {
      if (!PROHIBITED_TERM.test(line)) continue;
      if (GOVERNANCE_ACTION_LINE.test(line) && !PR_DECLARATION_HINT.test(line)) continue;
      violations.push({
        category: "pr-metadata",
        location: label,
        detail: `PR ${label} references prohibited Anthropic/Claude contribution: ${line.trim().slice(0, 140)}`,
      });
      return;
    }
  };
  checkField("title", metadata.title);
  checkField("body", metadata.body);
  return violations;
}

export function checkTrackedPaths(paths: readonly string[]): Violation[] {
  const violations: Violation[] = [];
  for (const rawPath of paths) {
    const path = normalizePath(rawPath);
    if (isOutsideControlledTree(path) || PATH_NAME_ALLOWLIST.has(path)) continue;

    if (PROHIBITED_TERM.test(path)) {
      violations.push({
        category: "forbidden-path",
        location: path,
        detail: "tracked path matches prohibited Claude/Anthropic path rule.",
      });
    }
  }
  return violations;
}

export function checkControlledFile(file: ControlledFile): Violation[] {
  const path = normalizePath(file.path);
  if (isOutsideControlledTree(path) || FULL_CONTENT_ALLOWLIST.has(path)) return [];

  const violations: Violation[] = [];
  const lines = file.content.split(/\r?\n/);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (!PROHIBITED_TERM.test(line)) continue;
    if (isAllowedGovernanceLine(path, line)) continue;
    violations.push({
      category: "forbidden-content",
      location: `${path}:${index + 1}`,
      detail: `prohibited Claude/Anthropic reference: ${line.trim().slice(0, 140)}`,
    });
  }
  return violations;
}

export function checkControlledContent(files: readonly ControlledFile[]): Violation[] {
  return files.flatMap(checkControlledFile);
}

export function checkLicenseIntegrity(rootLicense: string, ompLicense?: string): Violation[] {
  const violations: Violation[] = [];
  const requiredAnchors = [
    "SPDX-License-Identifier: LicenseRef-Apache-2.0-NC",
    "Anthropic, PBC",
    "Excluded Party",
    "NO CLAUDE EXCLUSION",
  ];
  for (const anchor of requiredAnchors) {
    if (!rootLicense.includes(anchor)) {
      violations.push({
        category: "license-integrity",
        location: "LICENSE",
        detail: `missing required Apache 2.0-NC anchor: ${anchor}`,
      });
    }
  }
  if (/no-claude\.com/i.test(rootLicense)) {
    violations.push({
      category: "license-integrity",
      location: "LICENSE",
      detail: "LICENSE must remain self-contained and must not link to no-claude.com.",
    });
  }
  if (ompLicense !== undefined) {
    const normalize = (text: string) => text.replace(/\r\n/g, "\n").trim();
    if (normalize(ompLicense) !== normalize(rootLicense)) {
      violations.push({
        category: "license-integrity",
        location: "plugins/omp/lorelum/LICENSE",
        detail: "plugins/omp/lorelum/LICENSE must match repository root LICENSE.",
      });
    }
  }
  return violations;
}

function runGit(args: readonly string[], cwd: string): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    const stderr = new TextDecoder().decode(result.stderr).trim();
    throw new Error(`git ${args.join(" ")} failed (exit ${result.exitCode}): ${stderr}`);
  }
  return new TextDecoder("utf-8").decode(result.stdout);
}

function readCommitsInRange(rangeArgs: readonly string[], cwd: string): CommitRecord[] {
  const format = "%H%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%B%x1e";
  const output = runGit(["log", `--format=${format}`, ...rangeArgs], cwd);
  const commits: CommitRecord[] = [];
  for (const entry of output.split("\x1e")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const parts = trimmed.split("\x1f");
    if (parts.length < 6) continue;
    commits.push({
      sha: parts[0]!.trim(),
      authorName: parts[1] ?? "",
      authorEmail: parts[2] ?? "",
      committerName: parts[3] ?? "",
      committerEmail: parts[4] ?? "",
      message: parts.slice(5).join("\x1f"),
    });
  }
  return commits;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object";
}

export async function readEventContext(
  eventName: string | undefined,
  eventPath: string | undefined,
): Promise<{ rangeArgs: string[]; pr: PullRequestMetadata }> {
  if (!eventPath) return { rangeArgs: ["-n", "1", "HEAD"], pr: {} };
  const parsed = JSON.parse(await readFile(eventPath, "utf8")) as unknown;
  if (!isRecord(parsed)) return { rangeArgs: ["-n", "1", "HEAD"], pr: {} };

  if (eventName === "pull_request" && isRecord(parsed.pull_request)) {
    const prObj = parsed.pull_request;
    const baseSha =
      isRecord(prObj.base) && typeof prObj.base.sha === "string" ? prObj.base.sha : undefined;
    const headSha =
      isRecord(prObj.head) && typeof prObj.head.sha === "string" ? prObj.head.sha : undefined;
    const rangeArgs =
      baseSha && headSha && SHA_PATTERN.test(baseSha) && SHA_PATTERN.test(headSha)
        ? [`${baseSha}..${headSha}`]
        : ["-n", "1", "HEAD"];
    return {
      rangeArgs,
      pr: {
        title: typeof prObj.title === "string" ? prObj.title : undefined,
        body: typeof prObj.body === "string" ? prObj.body : undefined,
      },
    };
  }

  if (eventName === "push") {
    const before = typeof parsed.before === "string" ? parsed.before : undefined;
    const after = typeof parsed.after === "string" ? parsed.after : undefined;
    const rangeArgs =
      before &&
      after &&
      before !== ZERO_SHA &&
      SHA_PATTERN.test(before) &&
      SHA_PATTERN.test(after)
        ? [`${before}..${after}`]
        : ["-n", "1", "HEAD"];
    return { rangeArgs, pr: {} };
  }

  return { rangeArgs: ["-n", "1", "HEAD"], pr: {} };
}

export async function runNoClaudeGate(options?: {
  readonly cwd?: string;
  readonly eventName?: string;
  readonly eventPath?: string;
  readonly range?: string;
}): Promise<Violation[]> {
  const cwd = options?.cwd ?? REPOSITORY_ROOT;
  const eventContext = options?.range
    ? { rangeArgs: [options.range], pr: {} }
    : await readEventContext(
        options?.eventName ?? process.env.GITHUB_EVENT_NAME,
        options?.eventPath ?? process.env.GITHUB_EVENT_PATH,
      );

  const commits = readCommitsInRange(eventContext.rangeArgs, cwd);
  const trackedPaths = runGit(["ls-files", "-z"], cwd)
    .split("\0")
    .filter((entry) => entry.length > 0);

  const violations: Violation[] = [
    ...checkCommitAttribution(commits),
    ...checkPullRequestMetadata(eventContext.pr),
    ...checkTrackedPaths(trackedPaths),
  ];

  for (const rawPath of trackedPaths) {
    const path = normalizePath(rawPath);
    if (isOutsideControlledTree(path) || FULL_CONTENT_ALLOWLIST.has(path)) continue;
    if (BINARY_EXTENSIONS.has(extname(path).toLowerCase())) continue;
    // eslint-disable-next-line no-await-in-loop -- Bounded sequential reads keep descriptor pressure low on Windows.
    const bytes = await Bun.file(join(cwd, path)).arrayBuffer();
    const view = new Uint8Array(bytes);
    if (view.includes(0)) continue;
    violations.push(
      ...checkControlledFile({
        path,
        content: new TextDecoder("utf-8").decode(view),
      }),
    );
  }

  const rootLicense = await readFile(join(cwd, "LICENSE"), "utf8");
  const ompLicense = await readFile(join(cwd, "plugins/omp/lorelum/LICENSE"), "utf8");
  violations.push(...checkLicenseIntegrity(rootLicense, ompLicense));

  return violations;
}

if (import.meta.main) {
  const rangeFlagIndex = process.argv.indexOf("--range");
  const range =
    rangeFlagIndex >= 0 && process.argv[rangeFlagIndex + 1]
      ? process.argv[rangeFlagIndex + 1]
      : undefined;

  const violations = await runNoClaudeGate({ range });
  if (violations.length > 0) {
    console.error(`No-Claude gate failed with ${violations.length} violation(s):`);
    for (const violation of violations) {
      console.error(`- [${violation.category}] ${violation.location}: ${violation.detail}`);
    }
    process.exit(1);
  }
  console.log("No-Claude gate passed.");
}
