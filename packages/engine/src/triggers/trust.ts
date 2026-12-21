import { lstat, open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

export interface ProjectTrustResolver {
  isTrusted(directory: string): Promise<boolean>;
}

type GitBoundary =
  | {
      readonly kind: "repo";
      readonly boundaryRoot: string;
      readonly commonGitDir: string;
    }
  | {
      readonly kind: "gitfile";
      readonly boundaryRoot: string;
      readonly dotGitFile: string;
      readonly resolvedGitDir: string;
      readonly commonGitDir?: string;
      readonly backPointerGitFile?: string;
    }
  | {
      readonly kind: "invalid-git";
      readonly boundaryRoot: string;
    }
  | {
      readonly kind: "none";
    };

interface ExplicitTrustedRoot {
  readonly canonicalRoot: string;
  readonly boundaryRoot?: string;
}

const MAX_GIT_METADATA_BYTES = 4_096;
const GITDIR_LINE_RE = /^gitdir:\s*(.+?)\s*$/m;

function pathKey(value: string): string {
  const normalized = resolve(value);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function samePath(left: string, right: string): boolean {
  return pathKey(left) === pathKey(right);
}

function isWithin(parent: string, child: string): boolean {
  const normalizedParent = pathKey(parent);
  const normalizedChild = pathKey(child);
  if (normalizedParent === normalizedChild) return true;
  const diff = relative(normalizedParent, normalizedChild);
  return diff.length > 0 && diff !== ".." && !diff.startsWith(`..${sep}`) && !isAbsolute(diff);
}

async function safeRealpath(target: string): Promise<string | undefined> {
  try {
    return await realpath(target);
  } catch {
    return undefined;
  }
}

async function readSmallRegularFile(filePath: string): Promise<string | undefined> {
  try {
    const handle = await open(filePath, "r");
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_GIT_METADATA_BYTES) return undefined;
      return await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

async function isBareGitRepository(canonicalDir: string): Promise<boolean> {
  const [headInfo, objectsInfo] = await Promise.all([
    lstat(join(canonicalDir, "HEAD")).catch(() => undefined),
    lstat(join(canonicalDir, "objects")).catch(() => undefined),
  ]);
  return Boolean(headInfo?.isFile() && objectsInfo?.isDirectory());
}

function isRegisteredWorktreeOf(
  boundary: Extract<GitBoundary, { kind: "gitfile" }>,
  commonGitDir: string,
): boolean {
  if (boundary.commonGitDir === undefined || boundary.backPointerGitFile === undefined) {
    return false;
  }
  if (!samePath(boundary.commonGitDir, commonGitDir)) return false;
  if (!samePath(dirname(boundary.resolvedGitDir), join(commonGitDir, "worktrees"))) return false;
  return samePath(boundary.backPointerGitFile, boundary.dotGitFile);
}

async function inspectGitFileBoundary(boundaryRoot: string, dotGit: string): Promise<GitBoundary> {
  const raw = await readSmallRegularFile(dotGit);
  const match = raw?.match(GITDIR_LINE_RE);
  const gitDirRaw = match?.[1]?.trim();
  if (!gitDirRaw) {
    return { kind: "invalid-git", boundaryRoot };
  }
  const absGitDir = isAbsolute(gitDirRaw) ? resolve(gitDirRaw) : resolve(boundaryRoot, gitDirRaw);
  const resolvedGitDir = await safeRealpath(absGitDir);
  const gitDirInfo = resolvedGitDir
    ? await lstat(resolvedGitDir).catch(() => undefined)
    : undefined;
  if (resolvedGitDir === undefined || !gitDirInfo?.isDirectory()) {
    return { kind: "invalid-git", boundaryRoot };
  }

  const [dotGitFile, commonRaw, backRaw] = await Promise.all([
    safeRealpath(dotGit),
    readSmallRegularFile(join(resolvedGitDir, "commondir")),
    readSmallRegularFile(join(resolvedGitDir, "gitdir")),
  ]);
  if (dotGitFile === undefined) {
    return { kind: "invalid-git", boundaryRoot };
  }

  const commonTrimmed = commonRaw?.trim();
  const backTrimmed = backRaw?.trim();
  const [commonGitDir, backPointerGitFile] = await Promise.all([
    commonTrimmed
      ? safeRealpath(
          isAbsolute(commonTrimmed)
            ? resolve(commonTrimmed)
            : resolve(resolvedGitDir, commonTrimmed),
        )
      : Promise.resolve(undefined),
    backTrimmed
      ? safeRealpath(
          isAbsolute(backTrimmed) ? resolve(backTrimmed) : resolve(resolvedGitDir, backTrimmed),
        )
      : Promise.resolve(undefined),
  ]);

  return {
    kind: "gitfile",
    boundaryRoot,
    dotGitFile,
    resolvedGitDir,
    ...(commonGitDir === undefined ? {} : { commonGitDir }),
    ...(backPointerGitFile === undefined ? {} : { backPointerGitFile }),
  };
}

/**
 * Inspect the nearest enclosing Git boundary for `canonicalDir` without spawning `git`.
 */
async function inspectGitBoundary(canonicalDir: string): Promise<GitBoundary> {
  for (let current = canonicalDir; ; current = dirname(current)) {
    const dotGit = join(current, ".git");
    // eslint-disable-next-line no-await-in-loop -- bounded upward walk to nearest Git boundary
    const info = await lstat(dotGit).catch(() => undefined);
    if (info !== undefined) {
      if (info.isDirectory() && !info.isSymbolicLink()) {
        // eslint-disable-next-line no-await-in-loop -- returns immediately on first boundary hit
        const commonGitDir = await safeRealpath(dotGit);
        if (commonGitDir === undefined) {
          return { kind: "invalid-git", boundaryRoot: current };
        }
        return { kind: "repo", boundaryRoot: current, commonGitDir };
      }
      if (info.isFile() && !info.isSymbolicLink()) {
        return inspectGitFileBoundary(current, dotGit);
      }
      return { kind: "invalid-git", boundaryRoot: current };
    }

    if (current === parse(current).root) break;
  }
  return { kind: "none" };
}

/**
 * Offline trust resolver for project-local `.lorelum/` layers.
 * Supports:
 * - Trusted Git repositories, their in-repo subdirectories, and bare repositories
 * - Legitimate sibling/child Git worktrees verified by three-way ownership under `<commonGitDir>/worktrees/`
 * - Explicitly trusted non-Git directories and their non-Git subdirectories
 * Rejects nested independent Git repositories, third-party submodules, and forged `.git` pointers
 * unless explicitly authorized in `trustedProjects`.
 */
export async function createProjectTrustResolver(
  trustedProjects: readonly string[],
): Promise<ProjectTrustResolver> {
  if (trustedProjects.length === 0) {
    return {
      async isTrusted() {
        return false;
      },
    };
  }

  const trustedCommonGitDirs = new Map<string, string>();
  const explicitGitRoots: ExplicitTrustedRoot[] = [];
  const trustedNonGitRoots: string[] = [];

  await Promise.all(
    trustedProjects.map(async (entry) => {
      const canonicalRoot = (await safeRealpath(entry)) ?? resolve(entry);
      const boundary = await inspectGitBoundary(canonicalRoot);

      if (boundary.kind === "repo") {
        explicitGitRoots.push({ canonicalRoot, boundaryRoot: boundary.boundaryRoot });
        // Only trusting the repository root (not a nested subpath alone) grants repo-wide & worktree trust.
        if (samePath(canonicalRoot, boundary.boundaryRoot)) {
          trustedCommonGitDirs.set(pathKey(boundary.commonGitDir), boundary.commonGitDir);
        }
        return;
      }

      if (boundary.kind === "gitfile") {
        explicitGitRoots.push({ canonicalRoot, boundaryRoot: boundary.boundaryRoot });
        if (
          samePath(canonicalRoot, boundary.boundaryRoot) &&
          boundary.commonGitDir !== undefined &&
          isRegisteredWorktreeOf(boundary, boundary.commonGitDir)
        ) {
          trustedCommonGitDirs.set(pathKey(boundary.commonGitDir), boundary.commonGitDir);
        }
        return;
      }

      if (boundary.kind === "none") {
        if (await isBareGitRepository(canonicalRoot)) {
          trustedCommonGitDirs.set(pathKey(canonicalRoot), canonicalRoot);
        } else {
          trustedNonGitRoots.push(canonicalRoot);
        }
      }
    }),
  );

  return {
    async isTrusted(directory: string): Promise<boolean> {
      const canonicalTarget = (await safeRealpath(directory)) ?? resolve(directory);
      const targetGit = await inspectGitBoundary(canonicalTarget);

      if (targetGit.kind === "invalid-git") {
        return false;
      }

      if (targetGit.kind === "repo") {
        if (trustedCommonGitDirs.has(pathKey(targetGit.commonGitDir))) {
          return true;
        }
        return explicitGitRoots.some(
          (root) =>
            root.boundaryRoot !== undefined &&
            samePath(root.boundaryRoot, targetGit.boundaryRoot) &&
            isWithin(root.canonicalRoot, canonicalTarget),
        );
      }

      if (targetGit.kind === "gitfile") {
        if (targetGit.commonGitDir !== undefined) {
          const trustedCommon = trustedCommonGitDirs.get(pathKey(targetGit.commonGitDir));
          if (trustedCommon !== undefined && isRegisteredWorktreeOf(targetGit, trustedCommon)) {
            return true;
          }
        }
        return explicitGitRoots.some(
          (root) =>
            root.boundaryRoot !== undefined &&
            samePath(root.boundaryRoot, targetGit.boundaryRoot) &&
            isWithin(root.canonicalRoot, canonicalTarget),
        );
      }

      return trustedNonGitRoots.some((root) => isWithin(root, canonicalTarget));
    },
  };
}
