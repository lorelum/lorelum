import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

import { CliError, cliErrorCodes } from "../runtime/errors.js";
import type { FeedbackReport } from "./types.js";

export interface FeedbackArtifact {
  readonly directory: string;
  readonly reportPath: string;
  readonly markdownPath: string;
}

function unsafeOutputError(path: string): CliError {
  return new CliError(
    cliErrorCodes.usageInvalid,
    `Feedback output directory is unsafe: ${path} must be a regular directory, not a symlink or file.`,
  );
}

function isEnoent(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function isAllowedSystemSymlink(info: Awaited<ReturnType<typeof lstat>>): boolean {
  // Allow only root-owned OS directory symlinks (e.g. macOS /tmp -> /private/tmp, /var -> /private/var).
  return process.platform !== "win32" && info.uid === 0;
}

/**
 * Ensures the output directory exists without following a symlinked target,
 * user-controlled symlinked ancestor, or newly created child segment, while
 * allowing root-owned OS ancestors such as `/tmp` and `/var` on macOS.
 */
async function ensureSafeDirectory(path: string): Promise<string> {
  const absolute = resolve(path);
  const segments: string[] = [];
  let cursor = absolute;
  while (true) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    segments.push(basename(cursor));
    cursor = parent;
  }

  let current = cursor;
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const next = join(current, segments[index]!);
    const isLeaf = index === 0;
    // eslint-disable-next-line no-await-in-loop -- walk ancestor chain strictly in order
    const info = await lstat(next).catch((error: unknown) => {
      if (isEnoent(error)) return undefined;
      throw error;
    });
    if (info === undefined) {
      // eslint-disable-next-line no-await-in-loop -- create missing segments sequentially
      await mkdir(next, { mode: 0o700 });
      // eslint-disable-next-line no-await-in-loop -- verify created segment is not a symlink
      const created = await lstat(next);
      if (!created.isDirectory() || created.isSymbolicLink()) throw unsafeOutputError(next);
      current = next;
      continue;
    }
    if (info.isSymbolicLink()) {
      if (isLeaf || !isAllowedSystemSymlink(info)) throw unsafeOutputError(next);
      // eslint-disable-next-line no-await-in-loop -- verify target of OS symlink is a directory
      const target = await stat(next).catch(() => undefined);
      if (target === undefined || !target.isDirectory()) throw unsafeOutputError(next);
      // eslint-disable-next-line no-await-in-loop -- resolve OS symlink before descending
      current = await realpath(next);
      continue;
    }
    if (!info.isDirectory()) throw unsafeOutputError(next);
    current = next;
  }
  return current;
}

async function writeAtomically(path: string, contents: string): Promise<void> {
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  const file = await open(
    temporary,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
    0o600,
  );
  try {
    await file.writeFile(contents, "utf8");
    await file.sync();
  } finally {
    await file.close();
  }
  try {
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

/** Publish both report views in one unique private directory or clean up on failure. */
export async function publishFeedbackArtifact(
  outputDirectory: string,
  report: FeedbackReport,
  markdown: string,
): Promise<FeedbackArtifact> {
  const safeRoot = await ensureSafeDirectory(outputDirectory);
  const directory = join(safeRoot, `feedback-${crypto.randomUUID()}`);
  await mkdir(directory, { mode: 0o700 });
  const reportPath = join(directory, "report.json");
  const markdownPath = join(directory, "report.md");
  try {
    await writeAtomically(reportPath, `${JSON.stringify(report, null, 2)}\n`);
    await writeAtomically(markdownPath, markdown);
    return { directory, reportPath, markdownPath };
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}
