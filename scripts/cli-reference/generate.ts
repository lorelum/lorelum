import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { commandSegments } from "../../packages/cli/src/command-path.js";
import {
  buildHelpCatalog,
  type CommandHelpView,
  type GroupHelpView,
  type HelpCatalog,
  type HelpOptionView,
  type RootHelpSectionView,
} from "../../packages/cli/src/help/catalog.js";
import { commandRegistry, type CommandDefinition } from "../../packages/cli/src/registry.js";

export type GenerationMode = "write" | "check";

export interface ReferenceFileSystem {
  readTextFile(relativePath: string): Promise<string>;
  writeTextFile(relativePath: string, content: string): Promise<void>;
}

export const cliReferenceTargetPaths = Object.freeze({
  en: "apps/site/content/docs/reference/commands.mdx",
  zh: "apps/site/content/docs/reference/commands.zh.mdx",
} as const);

export function createNodeReferenceFileSystem(repositoryRoot: string): ReferenceFileSystem {
  return {
    async readTextFile(relativePath) {
      return readFile(join(repositoryRoot, relativePath), "utf8");
    },
    async writeTextFile(relativePath, content) {
      const fullPath = join(repositoryRoot, relativePath);
      await mkdir(dirname(fullPath), { recursive: true });
      await writeFile(fullPath, content, "utf8");
    },
  };
}

export function parseMode(args: readonly string[]): GenerationMode {
  const write = args.includes("--write");
  const check = args.includes("--check");
  if (write === check || args.length !== 1) {
    throw new Error("Pass exactly one mode: --write or --check.");
  }
  return write ? "write" : "check";
}

export function renderCliReferencePages(
  definitions: readonly CommandDefinition[] = commandRegistry,
): Readonly<{ en: string; zh: string }> {
  const catalog = buildHelpCatalog(definitions);
  return {
    en: renderLocalePage(catalog, "en"),
    zh: renderLocalePage(catalog, "zh"),
  };
}

export async function synchronizeCliReference(options: {
  readonly repositoryRoot: string;
  readonly mode: GenerationMode;
  readonly definitions?: readonly CommandDefinition[];
  readonly fileSystem?: ReferenceFileSystem;
}): Promise<readonly string[]> {
  const fileSystem = options.fileSystem ?? createNodeReferenceFileSystem(options.repositoryRoot);
  const rendered = renderCliReferencePages(options.definitions ?? commandRegistry);
  const entries = [
    [cliReferenceTargetPaths.en, rendered.en],
    [cliReferenceTargetPaths.zh, rendered.zh],
  ] as const;

  if (options.mode === "write") {
    const written: string[] = [];
    for (const [relativePath, content] of entries) {
      // eslint-disable-next-line no-await-in-loop
      await fileSystem.writeTextFile(relativePath, content);
      written.push(relativePath);
    }
    return written;
  }

  const differences: string[] = [];
  for (const [relativePath, expected] of entries) {
    let actual: string | undefined;
    try {
      // eslint-disable-next-line no-await-in-loop
      actual = await fileSystem.readTextFile(relativePath);
    } catch {
      actual = undefined;
    }
    if (actual !== expected) differences.push(relativePath);
  }
  return differences;
}

const preferredFamilyOrder: Readonly<Record<string, readonly string[]>> = Object.freeze({
  pack: [
    "pack.install",
    "pack.list",
    "pack.outdated",
    "pack.update",
    "pack.remove",
    "pack.migrate",
  ],
  registry: [
    "registry.list",
    "registry.packs",
    "registry.add",
    "registry.set-default",
    "registry.remove",
  ],
  backend: [
    "backend.start",
    "backend.status",
    "backend.stop",
    "backend.lease.acquire",
    "backend.lease.renew",
    "backend.lease.release",
  ],
  model: ["model.status", "model.load", "model.unload"],
  index: ["index.status", "index.build", "index.rebuild", "index.operation"],
  cache: ["cache.status", "cache.prune"],
});

function renderLocalePage(catalog: HelpCatalog, locale: "en" | "zh"): string {
  const isZh = locale === "zh";
  const publicCommands = catalog.commands.filter((command) => command.visibility === "public");
  const internalCommands = catalog.commands.filter(
    (command) => command.visibility === "host-internal",
  );
  const commandById = new Map(publicCommands.map((command) => [command.id, command]));
  const groupByPrefix = new Map(catalog.groups.map((group) => [group.prefix, group]));
  const renderedCommandIds = new Set<string>();

  const lines: string[] = [
    "---",
    isZh ? "title: 全部命令与参数速查" : "title: All commands & options",
    isZh
      ? "description: 从 CLI 命令定义自动生成的完整命令语法、选项、默认值与约束速查表。"
      : "description: Auto-generated reference of every public Lorelum CLI command, option, default, and constraint.",
    "---",
    "",
    isZh
      ? "> 本页由 `bun run cli-reference:generate` 直接从 CLI 命令定义生成，按与 `lore --help` 相同的任务分组与命令族组织。工作流说明、结果状态与故障恢复见 [CLI 参考](../cli) 与各专题页；本机已安装版本请以 `lore <command> --help` 或 `lore describe <id> --json` 为准（纯 Markdown 版本见 [`commands.md`](./commands.md)）。"
      : "> Generated directly from the CLI command definitions via `bun run cli-reference:generate` and organized in the same task groups and command families as `lore --help`. For workflows, result states, and recovery steps, see [CLI reference](../cli) and the topic guides. Always verify your installed binary with `lore <command> --help` or `lore describe <id> --json` (raw Markdown: [`commands.md`](./commands.md)).",
    "",
    isZh ? "## 全局选项" : "## Global options",
    "",
    ...renderOptionsTable(catalog.globalOptions, isZh),
    "",
  ];

  // Track which top-level namespaces are rendered as a full command-family group in each section
  // so curated leaves (e.g. `pack.install`, `pack.list`) appear once inside their family block.
  const sectionGroups = new Set<string>();
  for (const section of catalog.root.sections) {
    for (const entry of section.entries) {
      if (entry.kind === "group") sectionGroups.add(entry.targetId);
    }
  }

  for (const section of catalog.root.sections) {
    lines.push(
      ...renderTaskSection(
        section,
        commandById,
        groupByPrefix,
        sectionGroups,
        renderedCommandIds,
        publicCommands,
        isZh,
      ),
    );
  }

  const remainingPublic = publicCommands.filter((command) => !renderedCommandIds.has(command.id));
  if (remainingPublic.length > 0) {
    lines.push(isZh ? "## 其他公开命令" : "## Other public commands", "");
    for (const command of remainingPublic) {
      renderedCommandIds.add(command.id);
      lines.push(...renderCommandSection(command, 3, isZh), "");
    }
  }

  if (internalCommands.length > 0) {
    lines.push(isZh ? "## 宿主内部命令" : "## Host-internal commands", "");
    lines.push(
      isZh
        ? "以下命令仅供对应宿主的运行时作用域调用，不列在默认 `lore --help` 根菜单中："
        : "These commands run only inside their host's active runtime scope and are omitted from the default `lore --help` root menu:",
      "",
    );
    for (const command of internalCommands) {
      lines.push(...renderCommandSection(command, 3, isZh), "");
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

function renderTaskSection(
  section: RootHelpSectionView,
  commandById: ReadonlyMap<string, CommandHelpView>,
  groupByPrefix: ReadonlyMap<string, GroupHelpView>,
  sectionGroups: ReadonlySet<string>,
  renderedCommandIds: Set<string>,
  publicCommands: readonly CommandHelpView[],
  isZh: boolean,
): string[] {
  const lines: string[] = [`## ${isZh ? section.titleZh : section.title}`, ""];
  const renderedGroupsInSection = new Set<string>();

  for (const entry of section.entries) {
    if (entry.kind === "command") {
      const topLevel = commandSegments(entry.targetId)[0]!;
      // If this section also renders the whole family group (e.g. `pack`), render the family
      // once at the position of its first curated entry so subcommands stay grouped together.
      if (sectionGroups.has(topLevel)) {
        if (!renderedGroupsInSection.has(topLevel)) {
          renderedGroupsInSection.add(topLevel);
          lines.push(
            ...renderFamilyGroup(
              topLevel,
              groupByPrefix.get(topLevel),
              publicCommands,
              renderedCommandIds,
              isZh,
            ),
          );
        }
        continue;
      }
      const command = commandById.get(entry.targetId);
      if (command === undefined || renderedCommandIds.has(command.id)) continue;
      renderedCommandIds.add(command.id);
      lines.push(...renderCommandSection(command, 3, isZh), "");
      continue;
    }

    if (renderedGroupsInSection.has(entry.targetId)) continue;
    renderedGroupsInSection.add(entry.targetId);
    lines.push(
      ...renderFamilyGroup(
        entry.targetId,
        groupByPrefix.get(entry.targetId),
        publicCommands,
        renderedCommandIds,
        isZh,
      ),
    );
  }

  return lines;
}

function renderFamilyGroup(
  prefix: string,
  group: GroupHelpView | undefined,
  publicCommands: readonly CommandHelpView[],
  renderedCommandIds: Set<string>,
  isZh: boolean,
): string[] {
  const familyCommands = sortFamilyCommands(
    prefix,
    publicCommands.filter(
      (command) => !renderedCommandIds.has(command.id) && commandSegments(command.id)[0] === prefix,
    ),
  );
  if (familyCommands.length === 0) return [];

  const shellPath = group?.shellPath ?? prefix;
  const summary = group?.summary;
  const lines: string[] = [`### ${shellPath}`, ""];
  if (summary !== undefined) {
    lines.push(
      isZh
        ? `${escapeMdxText(summary)}（本机查看子命令：${inlineCode(`lore ${shellPath} --help`)}）`
        : `${escapeMdxText(summary)} (list subcommands locally: ${inlineCode(`lore ${shellPath} --help`)})`,
      "",
    );
  }

  for (const command of familyCommands) {
    renderedCommandIds.add(command.id);
    const subcommandTitle = commandSegments(command.id).slice(1).join(" ");
    lines.push(...renderCommandSection(command, 4, isZh, subcommandTitle), "");
  }
  return lines;
}

function sortFamilyCommands(
  prefix: string,
  commands: readonly CommandHelpView[],
): readonly CommandHelpView[] {
  const order = preferredFamilyOrder[prefix];
  if (order === undefined) return commands;
  const rank = new Map(order.map((id, index) => [id, index]));
  return [...commands].sort((left, right) => {
    const leftRank = rank.get(left.id) ?? Number.MAX_SAFE_INTEGER;
    const rightRank = rank.get(right.id) ?? Number.MAX_SAFE_INTEGER;
    return leftRank - rightRank;
  });
}

function renderCommandSection(
  command: CommandHelpView,
  headingLevel: 3 | 4,
  isZh: boolean,
  headingTitle = command.shellPath,
): string[] {
  const hashes = "#".repeat(headingLevel);
  const lines: string[] = [
    `${hashes} ${headingTitle}`,
    "",
    escapeMdxText(command.summary),
    "",
    "```sh",
    command.usage,
    "```",
  ];

  if (command.arguments.length > 0) {
    lines.push("", isZh ? "**位置参数**" : "**Arguments**", "");
    lines.push(isZh ? "| 参数 | 说明 |" : "| Argument | Details |");
    lines.push("| --- | --- |");
    for (const argument of command.arguments) {
      const detail =
        argument.detail ??
        (argument.required ? (isZh ? "必填。" : "Required.") : isZh ? "可选。" : "Optional.");
      lines.push(`| ${inlineCodeCell(argument.syntax)} | ${escapeMdxTableCell(detail)} |`);
    }
  }

  const combinedOptions = [...command.commandOptions, ...command.contextOptions];
  if (combinedOptions.length > 0) {
    lines.push(
      "",
      isZh ? "**选项与适用上下文参数**" : "**Options & applicable context flags**",
      "",
    );
    lines.push(...renderOptionsTable(combinedOptions, isZh));
  }

  if (command.notes.length > 0) {
    lines.push("", isZh ? "**约束说明**" : "**Notes**", "");
    for (const note of command.notes) {
      lines.push(`- ${escapeMdxText(note)}`);
    }
  }

  if (command.examples.length > 0) {
    lines.push("", isZh ? "**示例**" : "**Examples**", "", "```sh", ...command.examples, "```");
  }

  lines.push(
    "",
    isZh
      ? `机读契约：${inlineCode(command.contractCommand)}`
      : `Machine contract: ${inlineCode(command.contractCommand)}`,
  );

  return lines;
}

function renderOptionsTable(options: readonly HelpOptionView[], isZh: boolean): string[] {
  const lines: string[] = [isZh ? "| 选项 | 说明 |" : "| Option | Details |", "| --- | --- |"];
  for (const option of options) {
    lines.push(`| ${inlineCodeCell(option.syntax)} | ${escapeMdxTableCell(option.detail)} |`);
  }
  return lines;
}

export function escapeMdxText(text: string): string {
  return text
    .replaceAll("\\", "\\\\")
    .replaceAll("{", "\\{")
    .replaceAll("}", "\\}")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function escapeMdxTableCell(text: string): string {
  return escapeMdxText(text).replaceAll("|", "\\|");
}

function inlineCode(text: string): string {
  return text.includes("`") ? `\`\` ${text} \`\`` : `\`${text}\``;
}

function inlineCodeCell(text: string): string {
  return inlineCode(text.replaceAll("|", "\\|"));
}

if (import.meta.main) {
  const mode = parseMode(process.argv.slice(2));
  const repositoryRoot = fileURLToPath(new URL("../../", import.meta.url));
  const paths = await synchronizeCliReference({ repositoryRoot, mode });
  if (mode === "write") {
    process.stdout.write(`Generated ${paths.length} CLI reference files.\n`);
  } else if (paths.length === 0) {
    process.stdout.write("CLI reference artifacts are up to date.\n");
  } else {
    process.stderr.write(
      `Out-of-date CLI reference files:\n${paths.map((path) => `- ${path}`).join("\n")}\nRun: bun run cli-reference:generate\n`,
    );
    process.exitCode = 1;
  }
}
