import { lstat, opendir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";

import {
  PACK_RESOURCE_ROOTS,
  parseFrontmatter,
  parseYaml,
  type ValidatePackOptions,
  type ValidationIssue,
} from "@lorelum/format";

import { createPackCandidate, type PackCandidate, type PackResource } from "../../model";
import { SnapshotFormatError } from "../errors";

export interface PackDirectoryLimits {
  readonly maxPracticeFiles: number;
  readonly maxEntries: number;
  readonly maxDirectories: number;
  readonly maxDirectoryDepth: number;
  readonly maxFileBytes: number;
  readonly maxTotalBytes: number;
}

export const defaultPackDirectoryLimits: PackDirectoryLimits = Object.freeze({
  maxPracticeFiles: 500,
  maxEntries: 2_048,
  maxDirectories: 256,
  maxDirectoryDepth: 32,
  maxFileBytes: 256 * 1024,
  maxTotalBytes: 16 * 1024 * 1024,
});

interface DecodeBudget {
  practiceFiles: number;
  entries: number;
  directories: number;
  totalBytes: number;
}

function relativePath(rootPath: string, filePath: string): string {
  return relative(rootPath, filePath).split(sep).join("/");
}

async function walkBoundedDirectory(
  directory: string,
  limits: PackDirectoryLimits,
  budget: DecodeBudget,
  kind: "practices" | "resources",
  depth = 0,
): Promise<string[]> {
  if (depth > limits.maxDirectoryDepth) {
    throw new SnapshotFormatError(directory, `${kind} directory exceeds the depth budget`);
  }
  let metadata;
  try {
    metadata = await lstat(directory);
  } catch (error) {
    if (kind === "resources" && (error as NodeJS.ErrnoException | null)?.code === "ENOENT") {
      return [];
    }
    throw new SnapshotFormatError(directory, `cannot inspect ${kind} directory`, error);
  }
  if (metadata.isSymbolicLink()) {
    throw new SnapshotFormatError(directory, "symbolic links are not allowed in a snapshot");
  }
  if (!metadata.isDirectory()) {
    throw new SnapshotFormatError(directory, `${kind} root is not a directory`);
  }
  budget.directories += 1;
  if (budget.directories > limits.maxDirectories) {
    throw new SnapshotFormatError(directory, "snapshot exceeds the directory budget");
  }
  let directoryHandle;
  try {
    directoryHandle = await opendir(directory);
  } catch (error) {
    throw new SnapshotFormatError(directory, `cannot read ${kind} directory`, error);
  }
  const paths: string[] = [];
  /* eslint-disable no-await-in-loop -- bounded recursive discovery shares one budget */
  for await (const entry of directoryHandle) {
    budget.entries += 1;
    if (budget.entries > limits.maxEntries) {
      throw new SnapshotFormatError(directory, "snapshot exceeds the directory-entry budget");
    }
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      throw new SnapshotFormatError(directory, "symbolic links are not allowed in a snapshot");
    }
    if (entry.isDirectory()) {
      paths.push(...(await walkBoundedDirectory(path, limits, budget, kind, depth + 1)));
    } else if (kind === "practices") {
      if (entry.isFile() && entry.name.endsWith(".md")) {
        budget.practiceFiles += 1;
        if (budget.practiceFiles > limits.maxPracticeFiles) {
          throw new SnapshotFormatError(directory, "snapshot exceeds the Practice file budget");
        }
        paths.push(path);
      }
    } else if (entry.isFile()) {
      paths.push(path);
    } else {
      throw new SnapshotFormatError(directory, "resources may contain only regular files");
    }
  }
  /* eslint-enable no-await-in-loop */
  return paths.sort();
}

async function readSnapshotBytes(
  snapshotPath: string,
  path: string,
  limits: PackDirectoryLimits,
  budget: DecodeBudget,
): Promise<Uint8Array> {
  try {
    const metadata = await lstat(path);
    if (metadata.isSymbolicLink()) {
      throw new SnapshotFormatError(snapshotPath, "symbolic links are not allowed in a snapshot");
    }
    if (!metadata.isFile()) {
      throw new SnapshotFormatError(snapshotPath, "snapshot path is not a regular file");
    }
    if (metadata.size > limits.maxFileBytes) {
      throw new SnapshotFormatError(snapshotPath, "snapshot file exceeds the per-file byte budget");
    }
    if (budget.totalBytes + metadata.size > limits.maxTotalBytes) {
      throw new SnapshotFormatError(snapshotPath, "snapshot exceeds the total byte budget");
    }
    const contents = await readFile(path);
    if (contents.byteLength > limits.maxFileBytes) {
      throw new SnapshotFormatError(snapshotPath, "snapshot file exceeds the per-file byte budget");
    }
    budget.totalBytes += contents.byteLength;
    if (budget.totalBytes > limits.maxTotalBytes) {
      throw new SnapshotFormatError(snapshotPath, "snapshot exceeds the total byte budget");
    }
    return contents;
  } catch (error) {
    if (error instanceof SnapshotFormatError) throw error;
    throw new SnapshotFormatError(
      snapshotPath,
      "cannot read " + relativePath(snapshotPath, path),
      error,
    );
  }
}

async function decodeDecisions(
  snapshotPath: string,
  limits: PackDirectoryLimits,
  budget: DecodeBudget,
): Promise<unknown[]> {
  const path = join(snapshotPath, "decisions.yaml");
  let raw: string;
  try {
    raw = (await readSnapshotBytes(snapshotPath, path, limits, budget)).toString();
  } catch (error) {
    if (
      error instanceof SnapshotFormatError &&
      (error.rootCause as NodeJS.ErrnoException | null)?.code === "ENOENT"
    ) {
      return [];
    }
    throw error;
  }
  let value: unknown;
  try {
    value = parseYaml(raw);
  } catch (error) {
    throw new SnapshotFormatError(snapshotPath, "decisions.yaml cannot be parsed as YAML", error);
  }
  if (!Array.isArray(value)) {
    throw new SnapshotFormatError(snapshotPath, "decisions.yaml must be a top-level sequence");
  }
  return value;
}

export interface DecodedSnapshot {
  readonly candidate: PackCandidate;
  readonly diagnostics: readonly ValidationIssue[];
}

/** Reads Pack files and applies the format validation gate before storage sees a candidate. */
export async function decodeSnapshot(
  snapshotPath: string,
  limits: PackDirectoryLimits = defaultPackDirectoryLimits,
  validateOptions?: ValidatePackOptions,
): Promise<DecodedSnapshot> {
  const budget: DecodeBudget = { practiceFiles: 0, entries: 0, directories: 0, totalBytes: 0 };
  const rawPack = (
    await readSnapshotBytes(snapshotPath, join(snapshotPath, "pack.yaml"), limits, budget)
  ).toString();
  let parsedYaml: unknown;
  try {
    parsedYaml = parseYaml(rawPack);
  } catch (error) {
    throw new SnapshotFormatError(snapshotPath, "pack.yaml cannot be parsed as YAML", error);
  }

  const practicePaths = await walkBoundedDirectory(
    join(snapshotPath, "practices"),
    limits,
    budget,
    "practices",
  );
  const practices: unknown[] = [];
  const sourcePaths: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const path of practicePaths) {
    // eslint-disable-next-line no-await-in-loop -- decoding shares one total-byte budget
    const raw = (await readSnapshotBytes(snapshotPath, path, limits, budget)).toString();
    let frontmatter;
    try {
      frontmatter = parseFrontmatter(raw);
    } catch (error) {
      throw new SnapshotFormatError(
        snapshotPath,
        "cannot parse " + relativePath(snapshotPath, path),
        error,
      );
    }
    const practice = { ...frontmatter.data, body: frontmatter.content };
    practices.push(practice);
    if (typeof (practice as Record<string, unknown>).id === "string") {
      sourcePaths[(practice as Record<string, unknown>).id as string] = relativePath(
        snapshotPath,
        path,
      );
    }
  }

  const resourcePaths: string[] = [];
  for (const directory of PACK_RESOURCE_ROOTS) {
    // eslint-disable-next-line no-await-in-loop -- discovery shares one bounded directory budget
    resourcePaths.push(
      ...(await walkBoundedDirectory(join(snapshotPath, directory), limits, budget, "resources")),
    );
  }
  resourcePaths.sort();
  const resources: PackResource[] = [];
  for (const path of resourcePaths) {
    resources.push({
      sourcePath: relativePath(snapshotPath, path),
      // eslint-disable-next-line no-await-in-loop -- decoding shares one total-byte budget
      bytes: await readSnapshotBytes(snapshotPath, path, limits, budget),
    });
  }

  const input = {
    pack: parsedYaml,
    practices,
    decisions: await decodeDecisions(snapshotPath, limits, budget),
  };
  return createPackCandidate(input, sourcePaths, resources, validateOptions);
}
