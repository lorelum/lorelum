import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, unlink, type FileHandle } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { dump, JSON_SCHEMA, load } from "js-yaml";

import { MAX_CONFIG_BYTES } from "./document/load";

const PROJECT_COMMENT = "# Lorelum project configuration. Edit sections as needed.\n";
const PACK_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
// eslint-disable-next-line no-control-regex -- reject NUL/control chars and lone CR in comment-only shortcut
const DISALLOWED_COMMENT_CHAR = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]|\r(?!\n)/;
const HAS_YAML_CONTENT = /^[ \t]*[^ \t\r\n#]/m;
const EMPTY_PROJECT_CONFIG: ProjectConfig = Object.freeze({});
const MISSING_RESULT: ProjectConfigLoadResult = Object.freeze({
  state: "missing",
  config: EMPTY_PROJECT_CONFIG,
});
const INVALID_RESULT: ProjectConfigLoadResult = Object.freeze({
  state: "invalid",
  config: EMPTY_PROJECT_CONFIG,
});
const VALID_EMPTY_RESULT: ProjectConfigLoadResult = Object.freeze({
  state: "valid",
  config: EMPTY_PROJECT_CONFIG,
});

export class ProjectConfigError extends Error {
  constructor() {
    super("The Lorelum project configuration is invalid or unreadable.");
    this.name = "ProjectConfigError";
  }
}

export interface ProjectPackConfig {
  readonly enabled?: boolean;
  readonly priority?: number;
}

export interface ProjectValidateConfig {
  readonly warnBroadTriggerPaths?: boolean;
}

/** A layer only declares the fields it changes; inheritance is resolved by Engine. */
export interface ProjectConfig {
  readonly inherit?: boolean;
  readonly base?: "user" | "none";
  readonly packs?: Readonly<Record<string, ProjectPackConfig>>;
  readonly validate?: ProjectValidateConfig;
}

export interface ProjectPaths {
  readonly rootDirectory: string;
  readonly lorelumDirectory: string;
  readonly configFile: string;
  readonly packsDirectory: string;
}

export interface ProjectConfigLoadResult {
  readonly state: "missing" | "valid" | "invalid";
  readonly config: ProjectConfig;
}

export interface InitializeProjectConfigResult {
  readonly created: boolean;
  readonly filePath: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Validate only the project-owned schema. Invalid layers are recoverable to callers. */
export function parseProjectConfig(value: unknown): ProjectConfig {
  if (!isPlainObject(value)) throw new ProjectConfigError();
  for (const key of Object.keys(value)) {
    if (key !== "inherit" && key !== "base" && key !== "packs" && key !== "validate") {
      throw new ProjectConfigError();
    }
  }

  const inherit = value.inherit;
  if (inherit !== undefined && typeof inherit !== "boolean") throw new ProjectConfigError();
  const base = value.base;
  if (base !== undefined && base !== "user" && base !== "none") throw new ProjectConfigError();

  const rawPacks = value.packs;
  if (rawPacks !== undefined && !isPlainObject(rawPacks)) throw new ProjectConfigError();
  const packs: Record<string, ProjectPackConfig> = Object.create(null) as Record<
    string,
    ProjectPackConfig
  >;
  if (rawPacks !== undefined) {
    for (const [name, rawSettings] of Object.entries(rawPacks)) {
      if (!PACK_NAME.test(name) || !isPlainObject(rawSettings)) throw new ProjectConfigError();
      for (const key of Object.keys(rawSettings)) {
        if (key !== "enabled" && key !== "priority") throw new ProjectConfigError();
      }
      const rawEnabled = rawSettings.enabled;
      const rawPriority = rawSettings.priority;
      if (rawEnabled !== undefined && typeof rawEnabled !== "boolean")
        throw new ProjectConfigError();
      if (
        rawPriority !== undefined &&
        (typeof rawPriority !== "number" || !Number.isSafeInteger(rawPriority))
      ) {
        throw new ProjectConfigError();
      }
      const enabled = rawEnabled as boolean | undefined;
      const priority = rawPriority as number | undefined;
      packs[name] = Object.freeze({
        ...(enabled === undefined ? {} : { enabled }),
        ...(priority === undefined ? {} : { priority }),
      });
    }
  }

  const rawValidate = value.validate;
  if (rawValidate !== undefined && !isPlainObject(rawValidate)) throw new ProjectConfigError();
  let validate: ProjectValidateConfig | undefined;
  if (rawValidate !== undefined) {
    for (const key of Object.keys(rawValidate)) {
      if (key !== "warnBroadTriggerPaths") throw new ProjectConfigError();
    }
    const rawWarnBroad = rawValidate.warnBroadTriggerPaths;
    if (rawWarnBroad !== undefined && typeof rawWarnBroad !== "boolean") {
      throw new ProjectConfigError();
    }
    validate = Object.freeze({
      ...(rawWarnBroad === undefined ? {} : { warnBroadTriggerPaths: rawWarnBroad }),
    });
  }

  return Object.freeze({
    ...(inherit === undefined ? {} : { inherit }),
    ...(base === undefined ? {} : { base }),
    ...(rawPacks === undefined ? {} : { packs: Object.freeze(packs) }),
    ...(validate === undefined ? {} : { validate }),
  });
}

/** Resolve project-local paths only; it deliberately performs no discovery or I/O. */
export function resolveProjectPaths(rootDirectory: string): ProjectPaths {
  if (!isAbsolute(rootDirectory)) throw new ProjectConfigError();
  const root = resolve(rootDirectory);
  const lorelumDirectory = join(root, ".lorelum");
  return Object.freeze({
    rootDirectory: root,
    lorelumDirectory,
    configFile: join(lorelumDirectory, "config.yaml"),
    packsDirectory: join(lorelumDirectory, "packs"),
  });
}

function hasCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

async function openRegularFile(
  path: string,
): Promise<{ readonly handle: FileHandle; readonly size: number } | undefined> {
  if (constants.O_NOFOLLOW !== undefined) {
    let handle: FileHandle;
    try {
      // O_NONBLOCK prevents hanging if a FIFO is placed at the config path;
      // regular files ignore O_NONBLOCK and handle.stat() rejects non-files.
      handle = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0),
      );
    } catch (error) {
      if (hasCode(error, "ENOENT")) return undefined;
      throw new ProjectConfigError();
    }
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_CONFIG_BYTES) {
        throw new ProjectConfigError();
      }
      return { handle, size: info.size };
    } catch (error) {
      await handle.close().catch(() => undefined);
      if (error instanceof ProjectConfigError) throw error;
      throw new ProjectConfigError();
    }
  }

  const info = await lstat(path).catch((error: unknown) => {
    if (hasCode(error, "ENOENT")) return undefined;
    throw new ProjectConfigError();
  });
  if (info === undefined) return undefined;
  if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_CONFIG_BYTES) {
    throw new ProjectConfigError();
  }
  try {
    const handle = await open(path, "r");
    return { handle, size: info.size };
  } catch {
    throw new ProjectConfigError();
  }
}

/**
 * Read one optional `.lorelum/config.yaml` layer without creating it. A bad
 * project file is reported as `invalid`, so callers can preserve valid parent
 * configuration and expose a degraded warning instead of aborting a query.
 */
export async function loadProjectConfig(rootDirectory: string): Promise<ProjectConfigLoadResult> {
  const paths = resolveProjectPaths(rootDirectory);
  let file: FileHandle | undefined;
  try {
    const parent = await lstat(paths.lorelumDirectory).catch((error: unknown) => {
      if (hasCode(error, "ENOENT")) return undefined;
      throw new ProjectConfigError();
    });
    if (parent === undefined) return MISSING_RESULT;
    if (parent.isSymbolicLink() || !parent.isDirectory()) throw new ProjectConfigError();
    const opened = await openRegularFile(paths.configFile);
    if (opened === undefined) return MISSING_RESULT;
    file = opened.handle;
    if (opened.size === 0) return VALID_EMPTY_RESULT;
    const source = await file.readFile("utf8");
    if (Buffer.byteLength(source, "utf8") > MAX_CONFIG_BYTES) throw new ProjectConfigError();
    if (!DISALLOWED_COMMENT_CHAR.test(source) && !HAS_YAML_CONTENT.test(source))
      return VALID_EMPTY_RESULT;
    const document = load(source, { schema: JSON_SCHEMA });
    const config = document === undefined ? EMPTY_PROJECT_CONFIG : parseProjectConfig(document);
    return Object.freeze({ state: "valid", config });
  } catch {
    return INVALID_RESULT;
  } finally {
    await file?.close().catch(() => undefined);
  }
}

async function requireProjectRoot(paths: ProjectPaths): Promise<void> {
  const info = await lstat(paths.rootDirectory).catch(() => undefined);
  if (info === undefined || info.isSymbolicLink() || !info.isDirectory())
    throw new ProjectConfigError();
}

async function ensureProjectDirectory(paths: ProjectPaths): Promise<void> {
  const existing = await lstat(paths.lorelumDirectory).catch((error: unknown) => {
    if (hasCode(error, "ENOENT")) return undefined;
    throw new ProjectConfigError();
  });
  if (existing !== undefined) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) throw new ProjectConfigError();
    return;
  }
  try {
    await mkdir(paths.lorelumDirectory, { mode: 0o755 });
  } catch (error) {
    if (!hasCode(error, "ENOENT") && !hasCode(error, "EEXIST")) {
      throw new ProjectConfigError();
    }
  }
  const created = await lstat(paths.lorelumDirectory).catch(() => undefined);
  if (created === undefined || created.isSymbolicLink() || !created.isDirectory()) {
    throw new ProjectConfigError();
  }
}

async function inspectExistingConfigFile(path: string): Promise<boolean> {
  const existing = await lstat(path).catch((error: unknown) => {
    if (hasCode(error, "ENOENT")) return undefined;
    throw new ProjectConfigError();
  });
  if (existing === undefined) return false;
  if (existing.isSymbolicLink() || !existing.isFile()) throw new ProjectConfigError();
  return true;
}

function serializeProjectConfig(document: ProjectConfig): string {
  const config = parseProjectConfig(document);
  try {
    const source = `${PROJECT_COMMENT}${dump(config, { noRefs: true, lineWidth: -1 })}`;
    if (Buffer.byteLength(source, "utf8") > MAX_CONFIG_BYTES) throw new ProjectConfigError();
    return source;
  } catch (error) {
    if (error instanceof ProjectConfigError) throw error;
    throw new ProjectConfigError();
  }
}

/** Create a project config once. Existing files are always left untouched. */
export async function initializeProjectConfig(
  rootDirectory: string,
  document: ProjectConfig = {},
): Promise<InitializeProjectConfigResult> {
  const paths = resolveProjectPaths(rootDirectory);
  await requireProjectRoot(paths);

  const existingDir = await lstat(paths.lorelumDirectory).catch((error: unknown) => {
    if (hasCode(error, "ENOENT")) return undefined;
    throw new ProjectConfigError();
  });
  if (existingDir !== undefined) {
    if (existingDir.isSymbolicLink() || !existingDir.isDirectory()) throw new ProjectConfigError();
    if (await inspectExistingConfigFile(paths.configFile)) {
      return Object.freeze({ created: false, filePath: paths.configFile });
    }
  }

  const serialized = serializeProjectConfig(document);
  if (existingDir === undefined) {
    await ensureProjectDirectory(paths);
    if (await inspectExistingConfigFile(paths.configFile)) {
      return Object.freeze({ created: false, filePath: paths.configFile });
    }
  }

  const temporary = `${paths.configFile}.tmp-${randomUUID()}`;
  let created = false;
  try {
    const file = await open(temporary, "wx", 0o644);
    created = true;
    try {
      await file.writeFile(serialized, "utf8");
      await file.sync();
    } finally {
      await file.close().catch(() => undefined);
    }
    try {
      await link(temporary, paths.configFile);
      return Object.freeze({ created: true, filePath: paths.configFile });
    } catch (error) {
      if (hasCode(error, "EEXIST")) {
        await inspectExistingConfigFile(paths.configFile);
        return Object.freeze({ created: false, filePath: paths.configFile });
      }
      throw error;
    }
  } catch (error) {
    if (error instanceof ProjectConfigError) throw error;
    throw new ProjectConfigError();
  } finally {
    if (created) await unlink(temporary).catch(() => undefined);
  }
}
