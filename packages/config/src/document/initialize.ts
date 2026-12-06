import { lstat, link, mkdir, open, stat, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { dump } from "js-yaml";
import { ConfigError } from "../failure";
import { MAX_CONFIG_BYTES, type LoadConfigOptions } from "./load";
import { resolveLorelumPaths } from "../paths/lorelum";

const INITIAL_COMMENT = "# Lorelum shared configuration. Edit sections as needed.\n";

export interface InitializeConfigResult {
  readonly created: boolean;
  readonly filePath: string;
}

/** Create the shared config once; existing files are never merged or replaced. */
export async function initializeConfig(
  options: LoadConfigOptions = {},
  initialDocument: Readonly<Record<string, unknown>> = {},
): Promise<InitializeConfigResult> {
  const filePath = options.filePath ?? resolveLorelumPaths(options.homeDirectory).configFile;
  if (!isAbsolute(filePath)) throw new ConfigError();
  const absoluteFilePath = resolve(filePath);
  const parent = dirname(absoluteFilePath);
  // Check existing parent/target first so an existing config file is never
  // disturbed even if initialDocument is irrelevant; validate before creating
  // a missing parent directory so invalid input leaves no stray directory.
  const parentExists = await inspectPrivateDirectory(parent);
  if (parentExists && (await inspectExistingTarget(absoluteFilePath))) {
    return { created: false, filePath: absoluteFilePath };
  }

  const source = serializeInitialDocument(initialDocument);
  if (!parentExists) {
    await createPrivateDirectory(parent);
    if (await inspectExistingTarget(absoluteFilePath)) {
      return { created: false, filePath: absoluteFilePath };
    }
  }

  const temporary = `${absoluteFilePath}.tmp-${randomUUID()}`;
  let temporaryCreated = false;
  try {
    const file = await open(temporary, "wx", 0o600);
    temporaryCreated = true;
    try {
      await file.writeFile(source, "utf8");
      await file.sync();
    } finally {
      await file.close().catch(() => undefined);
    }
    try {
      await link(temporary, absoluteFilePath);
      return { created: true, filePath: absoluteFilePath };
    } catch (error) {
      if (hasCode(error, "EEXIST")) {
        await inspectExistingTarget(absoluteFilePath);
        return { created: false, filePath: absoluteFilePath };
      }
      throw error;
    }
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError();
  } finally {
    if (temporaryCreated) await unlink(temporary).catch(() => {});
  }
}

function serializeInitialDocument(document: Readonly<Record<string, unknown>>): string {
  if (document === null || typeof document !== "object" || Array.isArray(document))
    throw new ConfigError();
  try {
    const json = JSON.stringify(document);
    if (json === undefined) throw new ConfigError();
    const source = `${INITIAL_COMMENT}${dump(document, { noRefs: true, lineWidth: -1 })}`;
    if (Buffer.byteLength(source, "utf8") > MAX_CONFIG_BYTES) throw new ConfigError();
    return source;
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError();
  }
}

/**
 * Walk ancestors to validate the config parent directory: rejects user-owned
 * symlink ancestors (such as a symlinked `$HOME`) and any symlinked leaf
 * `.lorelum`, while allowing root-owned OS directory symlinks (such as macOS
 * `/var` -> `/private/var` or `/tmp` -> `/private/tmp`).
 */
async function inspectPrivateDirectory(directory: string): Promise<boolean> {
  const absolute = resolve(directory);
  const root = parse(absolute).root;
  let current = root;
  /* eslint-disable no-await-in-loop -- each parent must be checked before its child. */
  for (const part of absolute
    .slice(root.length)
    .split(/[\\/]+/u)
    .filter(Boolean)) {
    current = join(current, part);
    const info = await lstat(current).catch((error: unknown) => {
      if (hasCode(error, "ENOENT")) return undefined;
      throw new ConfigError();
    });
    if (info === undefined) return false;
    if (info.isSymbolicLink()) {
      if (current === absolute || process.platform === "win32" || info.uid !== 0) {
        throw new ConfigError();
      }
      const target = await stat(current).catch(() => undefined);
      if (!target?.isDirectory()) throw new ConfigError();
      continue;
    }
    if (!info.isDirectory()) throw new ConfigError();
  }
  /* eslint-enable no-await-in-loop */
  return true;
}

async function createPrivateDirectory(directory: string): Promise<void> {
  const absolute = resolve(directory);
  const root = parse(absolute).root;
  let current = root;
  /* eslint-disable no-await-in-loop -- validate each parent before creating its child. */
  for (const part of absolute
    .slice(root.length)
    .split(/[\\/]+/u)
    .filter(Boolean)) {
    current = join(current, part);
    const info = await lstat(current).catch((error: unknown) => {
      if (hasCode(error, "ENOENT")) return undefined;
      throw new ConfigError();
    });
    if (info === undefined) {
      try {
        await mkdir(current, { mode: 0o700 });
      } catch (mkdirError) {
        if (!hasCode(mkdirError, "EEXIST")) throw new ConfigError();
      }
      const created = await lstat(current).catch(() => undefined);
      if (!created?.isDirectory() || created.isSymbolicLink()) throw new ConfigError();
      continue;
    }
    if (info.isSymbolicLink()) {
      if (current === absolute || process.platform === "win32" || info.uid !== 0) {
        throw new ConfigError();
      }
      const target = await stat(current).catch(() => undefined);
      if (!target?.isDirectory()) throw new ConfigError();
      continue;
    }
    if (!info.isDirectory()) throw new ConfigError();
  }
  /* eslint-enable no-await-in-loop */
}

async function inspectExistingTarget(path: string): Promise<boolean> {
  const info = await lstat(path).catch((error: unknown) => {
    if (hasCode(error, "ENOENT")) return undefined;
    throw new ConfigError();
  });
  if (info === undefined) return false;
  if (info.isSymbolicLink() || !info.isFile()) throw new ConfigError();
  return true;
}

function hasCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}
