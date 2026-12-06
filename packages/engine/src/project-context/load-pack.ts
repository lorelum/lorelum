import { lstat, opendir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

import {
  PackSchema,
  PracticeSchema,
  parseFrontmatter,
  parseYaml,
  type Pack,
} from "@lorelum/format";

import { canonicalizePractice } from "../local-store/model/canonical-practice";
import { isPracticeSourcePath } from "../local-store/model/candidate";
import type { EffectivePractice, PackSnapshot, PracticeSource } from "../local-store/model/types";

export interface LoadedProjectPack {
  readonly pack: PackSnapshot;
  readonly practices: readonly EffectivePractice[];
  readonly ignoredPracticeIds: readonly string[];
}

export class ProjectPackLoadError extends Error {
  constructor(message = "Project Pack cannot be safely loaded.", options?: ErrorOptions) {
    super(message, options);
    this.name = "ProjectPackLoadError";
  }
}

const MAX_PRACTICE_FILES = 500;
const MAX_ENTRIES = 2_048;
const MAX_DIRECTORIES = 256;
const MAX_DIRECTORY_DEPTH = 32;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;

interface Budget {
  entries: number;
  directories: number;
  practiceFiles: number;
  totalBytes: number;
}

function relativePath(rootPath: string, path: string): string {
  return relative(rootPath, path).split(sep).join("/");
}

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

async function readRegularFile(root: string, path: string, budget: Budget): Promise<string> {
  const rel = relativePath(root, path);
  let info;
  try {
    info = await lstat(path);
  } catch (error) {
    throw new ProjectPackLoadError(`Cannot stat project Pack file ${rel}`, { cause: error });
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new ProjectPackLoadError(
      `Project Pack file ${rel} is ${info.isSymbolicLink() ? "a symlink" : "not a regular file"}`,
    );
  }
  if (info.size > MAX_FILE_BYTES) {
    throw new ProjectPackLoadError(
      `Project Pack file ${rel} exceeds ${MAX_FILE_BYTES} bytes (${info.size})`,
    );
  }
  if (budget.totalBytes + info.size > MAX_TOTAL_BYTES) {
    throw new ProjectPackLoadError(
      `Project Pack exceeds total size budget (${MAX_TOTAL_BYTES} bytes)`,
    );
  }
  let content: Buffer;
  try {
    content = await readFile(path);
  } catch (error) {
    throw new ProjectPackLoadError(`Cannot read project Pack file ${rel}`, { cause: error });
  }
  if (content.byteLength > MAX_FILE_BYTES) {
    throw new ProjectPackLoadError(
      `Project Pack file ${rel} exceeds ${MAX_FILE_BYTES} bytes (${content.byteLength})`,
    );
  }
  budget.totalBytes += content.byteLength;
  if (budget.totalBytes > MAX_TOTAL_BYTES) {
    throw new ProjectPackLoadError(
      `Project Pack exceeds total size budget (${MAX_TOTAL_BYTES} bytes)`,
    );
  }
  return content.toString("utf8");
}

async function discoverPracticePaths(
  root: string,
  directory: string,
  budget: Budget,
  depth = 0,
): Promise<readonly string[]> {
  if (depth > MAX_DIRECTORY_DEPTH) {
    throw new ProjectPackLoadError(
      `Project Pack exceeds max directory depth (${MAX_DIRECTORY_DEPTH})`,
    );
  }
  if (depth === 0) {
    let dirInfo;
    try {
      dirInfo = await lstat(directory);
    } catch (error) {
      throw new ProjectPackLoadError(
        `Cannot stat project Pack directory ${relativePath(root, directory) || "."}`,
        { cause: error },
      );
    }
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
      throw new ProjectPackLoadError(
        `Project Pack directory ${relativePath(root, directory)} is ${dirInfo.isSymbolicLink() ? "a symlink" : "not a directory"}`,
      );
    }
  }
  budget.directories += 1;
  if (budget.directories > MAX_DIRECTORIES) {
    throw new ProjectPackLoadError(`Project Pack exceeds max directories (${MAX_DIRECTORIES})`);
  }
  let handle;
  try {
    handle = await opendir(directory);
  } catch (error) {
    throw new ProjectPackLoadError(
      `Cannot open project Pack directory ${relativePath(root, directory) || "."}`,
      { cause: error },
    );
  }
  const paths: string[] = [];
  /* eslint-disable no-await-in-loop -- bounded recursive traversal preserves one budget. */
  for await (const entry of handle) {
    budget.entries += 1;
    if (budget.entries > MAX_ENTRIES) {
      throw new ProjectPackLoadError(`Project Pack exceeds max directory entries (${MAX_ENTRIES})`);
    }
    if (entry.isSymbolicLink()) {
      throw new ProjectPackLoadError(
        `Project Pack entry ${relativePath(root, join(directory, entry.name))} is a symlink`,
      );
    }
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      paths.push(...(await discoverPracticePaths(root, path, budget, depth + 1)));
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".md")) {
      budget.practiceFiles += 1;
      if (budget.practiceFiles > MAX_PRACTICE_FILES) {
        throw new ProjectPackLoadError(
          `Project Pack exceeds max Practice files (${MAX_PRACTICE_FILES})`,
        );
      }
      const sourcePath = relativePath(root, path);
      if (!isPracticeSourcePath(sourcePath)) {
        throw new ProjectPackLoadError(`Invalid Practice source path ${sourcePath}`);
      }
      paths.push(path);
    }
  }
  /* eslint-enable no-await-in-loop */
  return paths.sort();
}

/**
 * Decode a project Pack without turning one malformed Practice into a Pack-wide
 * outage. Pack metadata, containment, and total size budgets remain all-or-nothing.
 */
export async function loadProjectPack(
  rootPath: string,
  options?: { readonly isEnabled?: (packName: string) => boolean },
): Promise<LoadedProjectPack> {
  let root;
  try {
    root = await lstat(rootPath);
  } catch (error) {
    throw new ProjectPackLoadError(`Cannot stat project Pack root ${rootPath}`, { cause: error });
  }
  if (root.isSymbolicLink() || !root.isDirectory()) {
    throw new ProjectPackLoadError(
      `Project Pack root ${rootPath} is ${root.isSymbolicLink() ? "a symlink" : "not a directory"}`,
    );
  }
  const budget: Budget = { entries: 0, directories: 0, practiceFiles: 0, totalBytes: 0 };
  let pack: Pack;
  try {
    const parsed = parseYaml(await readRegularFile(rootPath, join(rootPath, "pack.yaml"), budget));
    const result = PackSchema.safeParse(parsed);
    if (!result.success) {
      throw new ProjectPackLoadError(`Invalid pack.yaml: ${result.error.message}`, {
        cause: result.error,
      });
    }
    pack = result.data;
  } catch (error) {
    if (error instanceof ProjectPackLoadError) throw error;
    throw new ProjectPackLoadError("Failed to parse project Pack pack.yaml", { cause: error });
  }

  if (options?.isEnabled !== undefined && !options.isEnabled(pack.name)) {
    return { pack: pack as PackSnapshot, practices: [], ignoredPracticeIds: [] };
  }

  const paths = await discoverPracticePaths(rootPath, join(rootPath, "practices"), budget);
  const sources: PracticeSource[] = [];
  const ignoredPracticeIds: string[] = [];
  const seenIds = new Set<string>();
  for (const path of paths) {
    // eslint-disable-next-line no-await-in-loop -- reads share one bounded total-byte budget
    const text = await readRegularFile(rootPath, path, budget);
    let raw: unknown;
    try {
      const frontmatter = parseFrontmatter(text);
      raw = { ...frontmatter.data, body: frontmatter.content };
    } catch {
      ignoredPracticeIds.push(relativePath(rootPath, path));
      continue;
    }
    const parsed = PracticeSchema.safeParse(raw);
    const declaredId =
      typeof raw === "object" && raw !== null && "id" in raw && typeof raw.id === "string"
        ? raw.id
        : relativePath(rootPath, path);
    if (!parsed.success || seenIds.has(parsed.data.id)) {
      ignoredPracticeIds.push(parsed.success ? parsed.data.id : declaredId);
      continue;
    }
    seenIds.add(parsed.data.id);
    const canonicalPractice = canonicalizePractice(parsed.data);
    sources.push({
      packName: pack.name,
      practiceId: parsed.data.id,
      contentDigest: canonicalPractice.contentDigest,
      sourcePath: relativePath(rootPath, path),
      canonicalPractice,
    });
  }

  const practices: EffectivePractice[] = sources
    .map((source) => ({
      practiceId: source.practiceId,
      contentDigest: source.contentDigest,
      canonicalContent: source.canonicalPractice.canonicalContent,
      practice: source.canonicalPractice.practice,
      sources: [source],
    }))
    .sort((left, right) => compareCodeUnits(left.practiceId, right.practiceId));
  return {
    pack: pack as PackSnapshot,
    practices,
    ignoredPracticeIds: ignoredPracticeIds.sort(compareCodeUnits),
  };
}
