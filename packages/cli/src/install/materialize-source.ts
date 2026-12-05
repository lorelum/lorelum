import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  defaultPackDirectoryLimits,
  isPackResourcePath,
  isPracticeSourcePath,
} from "@lorelum/engine";
import type { RegistryRelease } from "@lorelum/format";

import { CliError, cliErrorCodes } from "../runtime/errors.js";

const GIT_TIMEOUT_MS = 60_000;
const MAX_GIT_STDERR_BYTES = 4_096;
const MAX_SOURCE_TREE_ENTRIES = 2_048;
const MAX_SOURCE_TREE_LISTING_BYTES = 1024 * 1024;
const REMOTE_GIT_PROTOCOL_CONFIG = [
  "-c",
  "protocol.allow=never",
  "-c",
  "protocol.https.allow=always",
  "-c",
  "protocol.ssh.allow=always",
] as const;

/**
 * Sandboxed child environment for every Git spawn (descriptor reads and
 * release materialization): no user Git config, no prompts, and fully
 * non-interactive SSH — BatchMode fails host-key and passphrase prompts fast
 * instead of hanging. SSH identity still flows through the ssh process
 * itself: default keys, ~/.ssh/config, known_hosts, and the agent socket.
 */
export function gitEnvironment(): Record<string, string | undefined> {
  return {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    TMPDIR: process.env.TMPDIR,
    GIT_ASKPASS: "",
    /* Git treats an empty value like /dev/null on every platform; os.devNull's
       Windows value (\\.\nul) is rejected by Git for Windows. */
    GIT_CONFIG_GLOBAL: "",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_SSH_COMMAND: "ssh -oBatchMode=yes",
    GIT_TERMINAL_PROMPT: "0",
  };
}

/**
 * Local Registry worktrees are source files, not remotes. In particular a
 * partial-clone promisor must not silently turn a local install into network
 * I/O when `show` or `cat-file` touches a missing object.
 */
export function localGitEnvironment(): Record<string, string | undefined> {
  return {
    ...gitEnvironment(),
    GIT_NO_LAZY_FETCH: "1",
    GIT_OPTIONAL_LOCKS: "0",
  };
}

interface SourceBlob {
  readonly objectId: string;
  readonly relativePath: string;
}

type BlobReader = (
  repositoryRoot: string,
  blobs: readonly SourceBlob[],
  git: MaterializeGitRunner,
) => Promise<Uint8Array[]>;

interface GitCommandOptions {
  readonly input?: Uint8Array;
  readonly outputLimit?: number;
}

export type MaterializeGitRunner = (
  arguments_: readonly string[],
  options?: GitCommandOptions,
) => Promise<Uint8Array>;

function sourceUnavailable(cause?: unknown): CliError {
  return new CliError(
    cliErrorCodes.sourceUnavailable,
    "The Pack source is unavailable.",
    undefined,
    cause === undefined ? undefined : { cause },
  );
}

function sourceInvalid(cause?: unknown): CliError {
  return new CliError(
    cliErrorCodes.sourceInvalid,
    "The Pack source is invalid.",
    undefined,
    cause === undefined ? undefined : { cause },
  );
}

function createBoundedTextTailCollector(
  stream: ReadableStream<Uint8Array> | number | undefined,
  maxBytes: number,
): { readonly promise: Promise<string>; cancel(): Promise<void> } {
  if (!(stream instanceof ReadableStream)) {
    return { promise: Promise.resolve(""), cancel: async () => undefined };
  }
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const promise = (async () => {
    try {
      /* eslint-disable no-await-in-loop -- stream chunks arrive serially */
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
        if (text.length > maxBytes) text = text.slice(-maxBytes);
      }
      /* eslint-enable no-await-in-loop */
      text += decoder.decode();
    } catch {
      // Cancelled or broken pipe; keep whatever diagnostic tail was already collected.
    }
    return text.trim().slice(-maxBytes);
  })();
  return {
    promise,
    cancel: async () => {
      await reader.cancel().catch(() => undefined);
    },
  };
}

export interface MaterializedPackSource {
  readonly directory: string;
  readonly resolvedRef: string;
  readonly resolvedCommit: string;
  cleanup(): Promise<void>;
}

async function runGitWithEnvironment(
  arguments_: readonly string[],
  options: GitCommandOptions = {},
  environment: Record<string, string | undefined>,
): Promise<Uint8Array> {
  const { input, outputLimit } = options;
  let subprocess: ReturnType<typeof Bun.spawn>;
  try {
    subprocess = Bun.spawn(["git", ...arguments_], {
      env: environment,
      ...(input === undefined ? {} : { stdin: input }),
      stderr: "pipe",
      stdout: outputLimit === undefined ? "ignore" : "pipe",
    });
  } catch (error) {
    throw sourceUnavailable(error);
  }
  if (outputLimit !== undefined && !(subprocess.stdout instanceof ReadableStream)) {
    throw sourceUnavailable(new Error("git subprocess did not expose stdout stream"));
  }
  const stderrCollector = createBoundedTextTailCollector(subprocess.stderr, MAX_GIT_STDERR_BYTES);
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    subprocess.kill();
    void stderrCollector.cancel();
  }, GIT_TIMEOUT_MS);
  try {
    let output: Uint8Array | undefined;
    if (outputLimit !== undefined) {
      const reader = (subprocess.stdout as ReadableStream<Uint8Array>).getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      /* eslint-disable no-await-in-loop -- a process stream must be consumed serially */
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        total += chunk.value.byteLength;
        if (total > outputLimit) {
          await reader.cancel();
          throw sourceInvalid(new Error(`git output exceeded limit (${outputLimit} bytes)`));
        }
        chunks.push(chunk.value);
      }
      /* eslint-enable no-await-in-loop */
      output = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        output.set(chunk, offset);
        offset += chunk.byteLength;
      }
    }
    const exitCode = await subprocess.exited;
    // Bound stderr drain after parent exit so a descendant holding the pipe open cannot stall git.
    const drainTimeout = setTimeout(() => {
      void stderrCollector.cancel();
    }, 100);
    const stderrTail = await stderrCollector.promise.finally(() => clearTimeout(drainTimeout));
    if (exitCode !== 0) {
      const subcommand = arguments_.find((arg) => !arg.startsWith("-")) ?? "git";
      const detail = stderrTail ? `: ${stderrTail}` : "";
      throw sourceUnavailable(
        new Error(
          `git ${subcommand} failed (exit=${exitCode}, signal=${subprocess.signalCode ?? "none"}, timedOut=${timedOut})${detail}`,
        ),
      );
    }
    return output ?? new Uint8Array();
  } catch (error) {
    try {
      subprocess.kill();
    } catch {
      // The process already exited; retain the primary typed error.
    }
    await stderrCollector.cancel();
    await subprocess.exited.catch(() => undefined);
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export async function runGit(
  arguments_: readonly string[],
  options: GitCommandOptions = {},
): Promise<Uint8Array> {
  return runGitWithEnvironment(
    [...REMOTE_GIT_PROTOCOL_CONFIG, ...arguments_],
    options,
    gitEnvironment(),
  );
}

/** Run read-only local Git commands without allowing protocol fallback/fetch. */
export async function runLocalGit(
  arguments_: readonly string[],
  options: GitCommandOptions = {},
): Promise<Uint8Array> {
  return runGitWithEnvironment(
    ["-c", "protocol.allow=never", "-c", "protocol.file.allow=never", ...arguments_],
    options,
    localGitEnvironment(),
  );
}

async function cloneRelease(
  ref: string,
  destination: string,
  repository: string,
  git: MaterializeGitRunner,
): Promise<void> {
  await git([
    "-c",
    "advice.detachedHead=false",
    "clone",
    "--depth",
    "1",
    "--single-branch",
    "--branch",
    ref,
    "--filter=tree:0",
    "--no-checkout",
    "--",
    repository,
    destination,
  ]);
}

async function readResolvedCommit(
  repositoryRoot: string,
  git: MaterializeGitRunner,
): Promise<string> {
  const output = await git(["-C", repositoryRoot, "rev-parse", "HEAD"], {
    outputLimit: 256,
  });
  const commit = new TextDecoder().decode(output).trim();
  if (!/^[0-9a-f]{40,64}$/.test(commit)) throw sourceInvalid();
  return commit;
}

function isConsumedPackPath(path: string): boolean {
  return (
    path === "pack.yaml" ||
    path === "decisions.yaml" ||
    isPracticeSourcePath(path) ||
    isPackResourcePath(path)
  );
}

/** A requested resource root is never an ignorable foreign file. */
function isResourceTreePath(path: string): boolean {
  return /^(?:references|assets|scripts)(?:\/|$)/u.test(path);
}

function parseSourceTree(output: Uint8Array, sourcePath: string): SourceBlob[] {
  const entries = new TextDecoder().decode(output).split(String.fromCharCode(0)).filter(Boolean);
  if (entries.length === 0 || entries.length > MAX_SOURCE_TREE_ENTRIES) {
    throw sourceInvalid();
  }

  const prefix = `${sourcePath}/`;
  const blobs: SourceBlob[] = [];
  const relativePaths = new Set<string>();
  let practiceFiles = 0;
  for (const entry of entries) {
    const separator = entry.indexOf("\t");
    if (separator < 0) throw sourceInvalid();
    const header = entry.slice(0, separator);
    const path = entry.slice(separator + 1);
    const match = /^(\d{6}) (blob|tree|commit) ([0-9a-f]{40,64})$/.exec(header);
    if (match === null) throw sourceInvalid();
    if (!path.startsWith(prefix)) throw sourceInvalid();
    const relativePath = path.slice(prefix.length);
    // Unknown Pack-root files remain intentionally out of the release
    // allowlist. A file inside a resource root is different: its root was
    // selected for materialization, so a malformed name must fail rather than
    // silently changing the source Pack before the decoder sees it.
    if (isResourceTreePath(relativePath) && !isPackResourcePath(relativePath)) {
      throw sourceInvalid();
    }
    if (!isConsumedPackPath(relativePath)) continue;
    if (!["100644", "100755"].includes(match[1]!) || match[2] !== "blob") {
      throw sourceInvalid();
    }
    if (relativePaths.has(relativePath)) throw sourceInvalid();
    relativePaths.add(relativePath);

    if (isPracticeSourcePath(relativePath)) {
      practiceFiles += 1;
      if (practiceFiles > defaultPackDirectoryLimits.maxPracticeFiles) throw sourceInvalid();
    }
    blobs.push({ objectId: match[3]!, relativePath });
  }
  if (!blobs.some((blob) => blob.relativePath === "pack.yaml")) throw sourceInvalid();
  return blobs.sort((left, right) =>
    left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0,
  );
}

async function inspectSourceTree(
  repositoryRoot: string,
  sourcePath: string,
  git: MaterializeGitRunner,
  revision = "HEAD",
): Promise<SourceBlob[]> {
  const output = await git(
    [
      "-C",
      repositoryRoot,
      "ls-tree",
      "-r",
      "-z",
      revision,
      "--",
      `${sourcePath}/pack.yaml`,
      `${sourcePath}/decisions.yaml`,
      `${sourcePath}/practices`,
      `${sourcePath}/references`,
      `${sourcePath}/assets`,
      `${sourcePath}/scripts`,
    ],
    { outputLimit: MAX_SOURCE_TREE_LISTING_BYTES },
  );
  return parseSourceTree(output, sourcePath);
}

function encodeObjectIds(objectIds: readonly string[]): Uint8Array {
  return new TextEncoder().encode(`${objectIds.join("\n")}\n`);
}

function parseBlobBatch(
  output: Uint8Array,
  blobs: readonly SourceBlob[],
  missingObjectIsUnavailable = false,
): Uint8Array[] {
  const contents: Uint8Array[] = [];
  let offset = 0;
  let totalBytes = 0;
  for (const blob of blobs) {
    const headerEnd = output.indexOf(0x0a, offset);
    if (headerEnd < 0) throw sourceInvalid();
    const header = new TextDecoder().decode(output.subarray(offset, headerEnd));
    const missing = /^([0-9a-f]{40,64}) missing$/.exec(header);
    if (missing !== null) {
      if (missing[1] === blob.objectId && missingObjectIsUnavailable) throw sourceUnavailable();
      throw sourceInvalid();
    }
    const match = /^([0-9a-f]{40,64}) blob ([0-9]+)$/.exec(header);
    if (match === null || match[1] !== blob.objectId) throw sourceInvalid();
    const byteLength = Number(match[2]);
    if (!Number.isSafeInteger(byteLength) || byteLength > defaultPackDirectoryLimits.maxFileBytes) {
      throw sourceInvalid();
    }
    const contentsStart = headerEnd + 1;
    const contentsEnd = contentsStart + byteLength;
    if (contentsEnd >= output.byteLength || output[contentsEnd] !== 0x0a) {
      throw sourceInvalid();
    }
    totalBytes += byteLength;
    if (totalBytes > defaultPackDirectoryLimits.maxTotalBytes) throw sourceInvalid();
    contents.push(output.subarray(contentsStart, contentsEnd));
    offset = contentsEnd + 1;
  }
  if (offset !== output.byteLength) throw sourceInvalid();
  return contents;
}

async function readBlobs(
  repositoryRoot: string,
  blobs: readonly SourceBlob[],
  git: MaterializeGitRunner,
): Promise<Uint8Array[]> {
  const batchObjectIds = blobs.map((blob) => blob.objectId);
  const fetchObjectIds = [...new Set(batchObjectIds)];
  await git(
    [
      "-C",
      repositoryRoot,
      "-c",
      "fetch.negotiationAlgorithm=noop",
      "fetch",
      "origin",
      "--no-tags",
      "--no-write-fetch-head",
      "--recurse-submodules=no",
      "--filter=blob:none",
      "--no-auto-gc",
      "--stdin",
    ],
    { input: encodeObjectIds(fetchObjectIds) },
  );
  const output = await git(
    ["-C", repositoryRoot, "cat-file", "--batch=%(objectname) %(objecttype) %(objectsize)"],
    {
      input: encodeObjectIds(batchObjectIds),
      outputLimit: defaultPackDirectoryLimits.maxTotalBytes + blobs.length * 128,
    },
  );
  return parseBlobBatch(output, blobs);
}

async function materializeBlobs(
  repositoryRoot: string,
  blobs: readonly SourceBlob[],
  targetDirectory: string,
  git: MaterializeGitRunner,
  read: BlobReader = readBlobs,
): Promise<void> {
  await mkdir(join(targetDirectory, "practices"), { recursive: true });
  const contents = await read(repositoryRoot, blobs, git);
  for (const [index, blob] of blobs.entries()) {
    const target = join(targetDirectory, ...blob.relativePath.split("/"));
    // eslint-disable-next-line no-await-in-loop -- each validated blob has one deterministic target
    await mkdir(dirname(target), { recursive: true });
    // eslint-disable-next-line no-await-in-loop -- writes remain serial with the shared byte budget
    await writeFile(target, contents[index]!, { flag: "wx", mode: 0o600 });
  }
}

async function readLocalBlobs(
  repositoryRoot: string,
  blobs: readonly SourceBlob[],
  git: MaterializeGitRunner,
): Promise<Uint8Array[]> {
  const batchObjectIds = blobs.map((blob) => blob.objectId);
  const output = await git(
    ["-C", repositoryRoot, "cat-file", "--batch=%(objectname) %(objecttype) %(objectsize)"],
    {
      input: encodeObjectIds(batchObjectIds),
      outputLimit: defaultPackDirectoryLimits.maxTotalBytes + blobs.length * 128,
    },
  );
  return parseBlobBatch(output, blobs, true);
}

/** Materialize only validated Pack blobs; no checkout or Git content filters run. */
export async function materializeRegistryRelease(
  release: RegistryRelease,
  repository: string,
  git: MaterializeGitRunner = runGit,
): Promise<MaterializedPackSource> {
  const temporaryRoot = await mkdtemp(join(tmpdir(), "lorelum-install-"));
  const repositoryRoot = join(temporaryRoot, "repository");
  const packDirectory = join(temporaryRoot, "pack");
  try {
    await cloneRelease(release.ref, repositoryRoot, repository, git);
    const resolvedCommit = await readResolvedCommit(repositoryRoot, git);
    const blobs = await inspectSourceTree(repositoryRoot, release.path, git);
    await materializeBlobs(repositoryRoot, blobs, packDirectory, git);
    return {
      directory: packDirectory,
      resolvedRef: release.ref,
      resolvedCommit,
      cleanup: () => rm(temporaryRoot, { force: true, recursive: true }),
    };
  } catch (error) {
    await rm(temporaryRoot, { force: true, recursive: true }).catch(() => undefined);
    if (error instanceof CliError) throw error;
    throw sourceInvalid(error);
  }
}

/** Materialize one local-Registry release without cloning, fetching, or checkout. */
export async function materializeLocalRegistryRelease(
  release: RegistryRelease,
  worktree: string,
  git: MaterializeGitRunner = runLocalGit,
): Promise<MaterializedPackSource> {
  const temporaryRoot = await mkdtemp(join(tmpdir(), "lorelum-install-"));
  const packDirectory = join(temporaryRoot, "pack");
  try {
    const commitOutput = await git(
      ["-C", worktree, "rev-parse", "--verify", `${release.ref}^{commit}`],
      {
        outputLimit: 256,
      },
    );
    const resolvedCommit = new TextDecoder().decode(commitOutput).trim();
    if (!/^[0-9a-f]{40,64}$/.test(resolvedCommit)) {
      throw sourceUnavailable(new Error(`Unexpected git rev-parse output for ${release.ref}`));
    }
    const blobs = await inspectSourceTree(worktree, release.path, git, resolvedCommit);
    await materializeBlobs(worktree, blobs, packDirectory, git, readLocalBlobs);
    return {
      directory: packDirectory,
      resolvedRef: release.ref,
      resolvedCommit,
      cleanup: () => rm(temporaryRoot, { force: true, recursive: true }),
    };
  } catch (error) {
    await rm(temporaryRoot, { force: true, recursive: true }).catch(() => undefined);
    if (error instanceof CliError) throw error;
    throw sourceUnavailable(error);
  }
}
