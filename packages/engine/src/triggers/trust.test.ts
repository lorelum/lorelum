import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createProjectTrustResolver } from "./trust";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

async function createFakeGitRepo(repoDir: string): Promise<string> {
  const gitDir = join(repoDir, ".git");
  await mkdir(join(gitDir, "objects"), { recursive: true });
  await writeFile(join(gitDir, "HEAD"), "ref: refs/heads/main\n", "utf8");
  return gitDir;
}

async function attachWorktree(
  commonGitDir: string,
  name: string,
  worktreeDir: string,
): Promise<void> {
  await mkdir(worktreeDir, { recursive: true });
  const adminDir = join(commonGitDir, "worktrees", name);
  await mkdir(adminDir, { recursive: true });
  const dotGitFile = join(worktreeDir, ".git");
  await writeFile(dotGitFile, `gitdir: ${adminDir}\n`, "utf8");
  await writeFile(join(adminDir, "commondir"), "../..\n", "utf8");
  await writeFile(join(adminDir, "gitdir"), `${dotGitFile}\n`, "utf8");
}

describe("createProjectTrustResolver", () => {
  test("trusts main repo, same-repo monorepo subdirs, and verified worktrees while isolating nested repos and submodules", async () => {
    const root = await makeTempDir("lore-trust-");
    const mainRepo = join(root, "main-repo");
    const commonGitDir = await createFakeGitRepo(mainRepo);
    const apiSubdir = join(mainRepo, "packages", "api");
    await mkdir(apiSubdir, { recursive: true });

    // Registered worktree in a completely different parent directory.
    const worktreeDir = join(root, "worktrees", "feat-1");
    const worktreeSubdir = join(worktreeDir, "packages", "api");
    await attachWorktree(commonGitDir, "feat-1", worktreeDir);
    await mkdir(worktreeSubdir, { recursive: true });

    // Independent nested Git repo inside mainRepo.
    const nestedRepo = join(mainRepo, "vendor", "nested-repo");
    await createFakeGitRepo(nestedRepo);

    // Third-party Git submodule inside mainRepo (gitdir under .git/modules/...).
    const submoduleDir = join(mainRepo, "vendor", "third-party-sub");
    const submoduleAdmin = join(commonGitDir, "modules", "third-party-sub");
    await mkdir(submoduleDir, { recursive: true });
    await mkdir(join(submoduleAdmin, "objects"), { recursive: true });
    await writeFile(join(submoduleAdmin, "HEAD"), "ref: refs/heads/main\n", "utf8");
    await writeFile(join(submoduleDir, ".git"), `gitdir: ${submoduleAdmin}\n`, "utf8");

    const resolver = await createProjectTrustResolver([mainRepo]);

    expect(await resolver.isTrusted(mainRepo)).toBe(true);
    expect(await resolver.isTrusted(apiSubdir)).toBe(true);
    expect(await resolver.isTrusted(worktreeDir)).toBe(true);
    expect(await resolver.isTrusted(worktreeSubdir)).toBe(true);

    // Nested independent repo and submodule must NOT inherit trust from mainRepo.
    expect(await resolver.isTrusted(nestedRepo)).toBe(false);
    expect(await resolver.isTrusted(submoduleDir)).toBe(false);

    // Explicitly trusting the submodule authorizes only that submodule.
    const explicitResolver = await createProjectTrustResolver([mainRepo, submoduleDir]);
    expect(await explicitResolver.isTrusted(submoduleDir)).toBe(true);
    expect(await explicitResolver.isTrusted(nestedRepo)).toBe(false);
  });

  test("rejects forged self-consistent dot-git directory outside trusted repo and stale worktree records", async () => {
    const root = await makeTempDir("lore-trust-forge-");
    const trustedRepo = join(root, "trusted-repo");
    const commonGitDir = await createFakeGitRepo(trustedRepo);

    // Attack 1: Forged self-consistent admin dir outside trustedRepo/.git/worktrees,
    // with commondir pointing to trustedRepo/.git and gitdir pointing back to evil/.git.
    const evilDir = join(root, "evil-repo");
    const evilAdmin = join(root, "evil-admin");
    await mkdir(evilDir, { recursive: true });
    await mkdir(evilAdmin, { recursive: true });
    const evilDotGit = join(evilDir, ".git");
    await writeFile(evilDotGit, `gitdir: ${evilAdmin}\n`, "utf8");
    await writeFile(join(evilAdmin, "commondir"), `${commonGitDir}\n`, "utf8");
    await writeFile(join(evilAdmin, "gitdir"), `${evilDotGit}\n`, "utf8");

    // Attack 2: Evil dir points directly to a real worktree admin record whose gitdir points elsewhere.
    const realWt = join(root, "real-wt");
    await attachWorktree(commonGitDir, "real-wt", realWt);
    const hijackedDir = join(root, "hijacked");
    await mkdir(hijackedDir, { recursive: true });
    await writeFile(
      join(hijackedDir, ".git"),
      `gitdir: ${join(commonGitDir, "worktrees", "real-wt")}\n`,
      "utf8",
    );

    const resolver = await createProjectTrustResolver([trustedRepo]);
    expect(await resolver.isTrusted(realWt)).toBe(true);
    expect(await resolver.isTrusted(evilDir)).toBe(false);
    expect(await resolver.isTrusted(hijackedDir)).toBe(false);
  });

  test("supports bare repositories, sibling worktree trust, and non-Git trusted directories", async () => {
    const root = await makeTempDir("lore-trust-bare-");

    // Bare repo + two sibling worktrees.
    const bareRepo = join(root, "repo.git");
    await mkdir(join(bareRepo, "objects"), { recursive: true });
    await writeFile(join(bareRepo, "HEAD"), "ref: refs/heads/main\n", "utf8");
    const wtA = join(root, "wt-a");
    const wtB = join(root, "wt-b");
    await attachWorktree(bareRepo, "wt-a", wtA);
    await attachWorktree(bareRepo, "wt-b", wtB);

    const bareResolver = await createProjectTrustResolver([bareRepo]);
    expect(await bareResolver.isTrusted(wtA)).toBe(true);
    expect(await bareResolver.isTrusted(wtB)).toBe(true);

    const siblingResolver = await createProjectTrustResolver([wtA]);
    expect(await siblingResolver.isTrusted(wtB)).toBe(true);

    // Non-Git trusted directory trusts ordinary subdirectories but not nested Git repos.
    const plainDir = join(root, "plain-project");
    const plainSub = join(plainDir, "docs");
    const nestedGitInsidePlain = join(plainDir, "cloned-repo");
    await mkdir(plainSub, { recursive: true });
    await createFakeGitRepo(nestedGitInsidePlain);

    const plainResolver = await createProjectTrustResolver([plainDir]);
    expect(await plainResolver.isTrusted(plainDir)).toBe(true);
    expect(await plainResolver.isTrusted(plainSub)).toBe(true);
    expect(await plainResolver.isTrusted(nestedGitInsidePlain)).toBe(false);
  });
});
