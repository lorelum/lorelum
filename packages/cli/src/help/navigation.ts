export type RootSectionId = "start-here" | "knowledge" | "diagnose" | "advanced";

export interface RootSectionSpec {
  readonly id: RootSectionId;
  readonly title: string;
  readonly titleZh: string;
  readonly entries: readonly RootEntrySpec[];
}

export type RootEntrySpec =
  | Readonly<{ kind: "command"; id: string; summary?: string }>
  | Readonly<{ kind: "group"; prefix: string; summary: string }>;

/**
 * Host-internal commands that remain reachable via their own group/leaf `--help`
 * and `lore describe --json`, but do not occupy space in the default root menu.
 */
export const hiddenFromRootCommands: ReadonlySet<string> = new Set(["reminder.dismiss"]);

/** Ordered root example IDs resolved from the owning `CommandDefinition.help.examples`. */
export const rootExampleIds: readonly string[] = Object.freeze([
  "root-install",
  "root-query",
  "root-get",
]);

/** Direct Markdown endpoint surfaced in root Help so Agents can fetch docs without HTML bloat. */
export const cliDocsMarkdownUrl = "https://lorelum.com/en/docs/cli.md";

/** Group descriptions used on the root menu and generated reference navigation. */
export const groupSummaries: Readonly<Record<string, string>> = Object.freeze({
  pack: "Manage installed Knowledge Packs",
  registry: "Manage Registry sources and browse remote Packs",
  cache: "Inspect or clear derived query cache",
  backend: "Manage the local Backend daemon",
  "backend.lease": "Manage Backend task leases",
  model: "Manage the embedding model",
  index: "Inspect or rebuild the semantic index",
  context: "Inspect active ProjectContext layers",
  feedback: "Prepare a local feedback draft",
  i18n: "Synchronize Pack translations",
  hint: "Manage active session read-Practice hints",
  trigger: "Inspect deterministic Practice trigger policies",
  reminder: "Manage active agent lookup reminders",
});

/** Curated task-oriented root Help sections; unmapped public commands fall into `advanced`. */
export const rootNavigationSections: readonly RootSectionSpec[] = Object.freeze([
  {
    id: "start-here",
    title: "Start here",
    titleZh: "首次使用",
    entries: [
      { kind: "command", id: "pack.install", summary: "Install a Pack" },
      { kind: "command", id: "pack.list", summary: "Browse installed Packs" },
      {
        kind: "group",
        prefix: "pack",
        summary: "More Pack commands (outdated, update, remove)",
      },
      { kind: "command", id: "init", summary: "Set up a Lorelum project" },
    ],
  },
  {
    id: "knowledge",
    title: "Knowledge",
    titleZh: "知识检索",
    entries: [
      { kind: "command", id: "query", summary: "Find relevant Practices" },
      { kind: "command", id: "get", summary: "Read a Practice in full" },
      { kind: "group", prefix: "registry", summary: groupSummaries.registry! },
    ],
  },
  {
    id: "diagnose",
    title: "Diagnose",
    titleZh: "诊断排障",
    entries: [
      { kind: "command", id: "logs", summary: "Inspect or prune local logs" },
      { kind: "command", id: "context.status", summary: "Inspect active ProjectContext layers" },
      {
        kind: "command",
        id: "trigger.explain",
        summary: "Explain deterministic trigger decisions offline",
      },
      { kind: "group", prefix: "cache", summary: groupSummaries.cache! },
      { kind: "command", id: "feedback.draft", summary: "Prepare a local feedback draft" },
    ],
  },
  {
    id: "advanced",
    title: "Advanced",
    titleZh: "进阶管理",
    entries: [
      { kind: "group", prefix: "backend", summary: groupSummaries.backend! },
      { kind: "group", prefix: "model", summary: groupSummaries.model! },
      { kind: "group", prefix: "index", summary: groupSummaries.index! },
      { kind: "group", prefix: "hint", summary: groupSummaries.hint! },
      { kind: "command", id: "validate", summary: "Validate a Pack directory" },
      { kind: "command", id: "format", summary: "Format Pack files" },
      { kind: "command", id: "i18n.sync", summary: "Synchronize Pack translations" },
      { kind: "command", id: "update", summary: "Check for or apply CLI updates" },
      { kind: "command", id: "describe", summary: "Inspect the installed JSON command contract" },
    ],
  },
]);
