import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { z } from "zod";
import { backendSettingsSchema } from "../config/model";
import { embeddingConfigSchema } from "../config/embedding";
import { rerankerConfigSchema } from "../config/reranker";
import { BackendError } from "../protocol/errors";

export const MAX_RUNTIME_RECORD_BYTES = 6_144;

const runtimeRecordStructureSchema = z.strictObject({
  instanceId: z.string().regex(/^[a-f0-9-]{36}$/),
  secret: z.string().regex(/^[a-f0-9]{64}$/),
  buildIdentity: z.string().min(1).max(128),
  protocolVersion: z.number().int(),
  pid: z.number().int().min(1),
  startedAt: z.string().min(1),
  settings: backendSettingsSchema.optional(),
  embedding: embeddingConfigSchema.optional(),
  reranker: rerankerConfigSchema.optional(),
});
export const runtimeRecordSchema = runtimeRecordStructureSchema.refine(
  (record) => Buffer.byteLength(JSON.stringify(record), "utf8") <= MAX_RUNTIME_RECORD_BYTES,
);
export type RuntimeRecord = z.infer<typeof runtimeRecordSchema>;

export function statePath(directory: string): string {
  return join(directory, "instance.json");
}

export function hasCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function assertPrivateStat(
  path: string,
  info: {
    isSymbolicLink(): boolean;
    isFile(): boolean;
    nlink: number;
    uid: number;
    mode: number;
  },
): void {
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new BackendError("backend.state-invalid", {
      cause: new Error(
        `Runtime file ${path} is ${info.isSymbolicLink() ? "a symlink" : "not a regular file"}`,
      ),
    });
  }
  if (info.nlink > 1) {
    throw new BackendError("backend.state-invalid", {
      cause: new Error(`Runtime file ${path} has ${info.nlink} hard links (expected 1)`),
    });
  }
  if (process.platform !== "win32") {
    const uid = process.getuid?.();
    if (info.uid !== uid) {
      throw new BackendError("backend.state-invalid", {
        cause: new Error(`Runtime file ${path} is owned by uid ${info.uid} (expected ${uid})`),
      });
    }
    if ((info.mode & 0o077) !== 0) {
      throw new BackendError("backend.state-invalid", {
        cause: new Error(
          `Runtime file ${path} has group/other permissions 0${(info.mode & 0o777).toString(8)}`,
        ),
      });
    }
  }
}

/** Trust normal parent paths while keeping the runtime directory itself private. */
export async function checkDirectory(directory: string, create = false): Promise<boolean> {
  const absolute = resolve(directory);
  try {
    if (create) await mkdir(absolute, { recursive: true, mode: 0o700 });
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
  }
  try {
    const info = await lstat(absolute);
    // Windows reports neither a uid nor meaningful mode bits; privacy there is the
    // per-user profile root, so only the structural checks apply.
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new BackendError("backend.state-invalid", {
        cause: new Error(
          `Runtime directory ${absolute} is ${info.isSymbolicLink() ? "a symlink" : "not a directory"}`,
        ),
      });
    }
    if (process.platform !== "win32") {
      const uid = process.getuid?.();
      if (info.uid !== uid) {
        throw new BackendError("backend.state-invalid", {
          cause: new Error(
            `Runtime directory ${absolute} is owned by uid ${info.uid} (expected ${uid})`,
          ),
        });
      }
      if ((info.mode & 0o077) !== 0) {
        throw new BackendError("backend.state-invalid", {
          cause: new Error(
            `Runtime directory ${absolute} has group/other permissions 0${(info.mode & 0o777).toString(8)}`,
          ),
        });
      }
    }
    return true;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return false;
    throw error;
  }
}

/** Validate a private file and return its size and inode, or undefined if missing. */
export async function statPrivateFileInfo(
  path: string,
): Promise<{ readonly size: number; readonly ino: number } | undefined> {
  try {
    const info = await lstat(path);
    assertPrivateStat(path, info);
    return { size: info.size, ino: info.ino };
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  }
}

/** Validate a private file and return its size, or undefined if missing. */
export async function statPrivateFile(path: string): Promise<number | undefined> {
  return (await statPrivateFileInfo(path))?.size;
}

export async function assertPrivateFile(path: string): Promise<boolean> {
  return (await statPrivateFile(path)) !== undefined;
}

/** Open with O_NOFOLLOW and verify ownership, mode, hardlinks, and size on the open descriptor. */
export async function readPrivateJsonFile(
  directory: string,
  path: string,
  maxBytes: number,
): Promise<unknown> {
  if (!(await checkDirectory(directory))) return undefined;
  // Windows lacks POSIX O_NOFOLLOW semantics for symlinks, so keep lstat before open there.
  if (process.platform === "win32" && !(await assertPrivateFile(path))) return undefined;
  const file = await open(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  ).catch((error: unknown) => {
    if (hasCode(error, "ENOENT")) return undefined;
    throw new BackendError("backend.state-invalid", { cause: error });
  });
  if (file === undefined) return undefined;
  try {
    const info = await file.stat();
    assertPrivateStat(path, info);
    if (info.size > maxBytes) {
      throw new BackendError("backend.state-invalid", {
        cause: new Error(`Runtime file ${path} size ${info.size} exceeds max ${maxBytes}`),
      });
    }
    return JSON.parse(await file.readFile("utf8")) as unknown;
  } catch (error) {
    if (error instanceof BackendError) throw error;
    throw new BackendError("backend.state-invalid", { cause: error });
  } finally {
    await file.close();
  }
}

export async function writePrivateJsonFile(
  path: string,
  temporary: string,
  serialized: string,
  maxBytes: number,
  cleanupTemporaryOnError = false,
): Promise<void> {
  const byteLength = Buffer.byteLength(serialized, "utf8");
  if (byteLength > maxBytes) {
    throw new BackendError("backend.state-invalid", {
      cause: new Error(`Runtime file ${path} size ${byteLength} exceeds max ${maxBytes}`),
    });
  }
  const file = await open(temporary, "wx", 0o600);
  try {
    await file.writeFile(serialized);
    await file.sync();
  } finally {
    await file.close();
  }
  if (!cleanupTemporaryOnError) {
    await rename(temporary, path);
    return;
  }
  try {
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

export async function readRecord(directory: string): Promise<RuntimeRecord | undefined> {
  const path = statePath(directory);
  const raw = await readPrivateJsonFile(directory, path, MAX_RUNTIME_RECORD_BYTES);
  if (raw === undefined) return undefined;
  const result = runtimeRecordStructureSchema.safeParse(raw);
  if (!result.success) {
    throw new BackendError("backend.state-invalid", {
      cause: new Error(`Runtime record ${path} schema invalid: ${result.error.message}`),
    });
  }
  return result.data;
}

export async function writeRecord(
  directory: string,
  record: z.input<typeof runtimeRecordSchema>,
): Promise<void> {
  const parsed = runtimeRecordStructureSchema.safeParse(record);
  if (!parsed.success) {
    throw new BackendError("backend.state-invalid", {
      cause: new Error(`Runtime record write schema invalid: ${parsed.error.message}`),
    });
  }
  await writePrivateJsonFile(
    statePath(directory),
    join(directory, `${parsed.data.instanceId}.tmp`),
    JSON.stringify(parsed.data),
    MAX_RUNTIME_RECORD_BYTES,
  );
}

export async function removeRecord(directory: string, instanceId: string): Promise<void> {
  const current = await readRecord(directory);
  if (current?.instanceId === instanceId) {
    try {
      await unlink(statePath(directory));
    } catch (error) {
      if (!hasCode(error, "ENOENT")) throw error;
    }
  }
}
