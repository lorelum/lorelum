/* eslint-disable no-await-in-loop -- Digest reads must be bounded and ordered. */
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { noopEmitter, type LogEmitter } from "@lorelum/log";
import { EmbeddingError, type ResourceFailure } from "../modules/embedding/errors";

const HASH_CHUNK_BYTES = 4 * 1024 * 1024;

type ResourceIdentity = Pick<ResourceFailure, "kind" | "file">;

/** Verify ordinary readable model files, or the required native executable, during preparation. */
export async function verifyResource(
  path: string,
  bytes: number,
  digest: string,
  signal: AbortSignal,
  resource: ResourceIdentity,
  diagnostics: LogEmitter = noopEmitter,
): Promise<void> {
  const invalid = (
    check: ResourceFailure["check"],
    expected?: string,
    actual?: string,
    cause?: unknown,
  ) => {
    const failure = {
      ...resource,
      check,
      ...(expected === undefined ? {} : { expected }),
      ...(actual === undefined ? {} : { actual }),
    };
    diagnostics.emit({
      level: "debug",
      component: "backend",
      event: "backend.resource.failed",
      path,
      resource: failure,
      ...(cause === undefined ? {} : { error: cause }),
    });
    return new EmbeddingError(
      resource.kind === "native"
        ? "embedding.native-resource-invalid"
        : "embedding.resource-invalid",
      cause === undefined ? undefined : { cause },
      failure,
    );
  };
  signal.throwIfAborted();
  diagnostics.emit({
    level: "debug",
    component: "backend",
    event: "backend.resource.verifying",
    path,
    resource,
    expectedBytes: bytes,
    expectedSha256: digest,
  });
  const file = await open(
    path,
    constants.O_RDONLY | (resource.kind === "native" ? (constants.O_NOFOLLOW ?? 0) : 0),
  ).catch((error: unknown) => {
    if (signal.aborted) throw error;
    throw invalid(
      error instanceof Error && "code" in error && error.code === "ENOENT" ? "missing" : "invalid",
      undefined,
      undefined,
      error,
    );
  });
  try {
    const info = await file.stat();
    if (!info.isFile()) {
      throw invalid(
        "invalid",
        undefined,
        undefined,
        new Error(`Resource ${path} is not a regular file`),
      );
    }
    if (info.size !== bytes) throw invalid("size-mismatch", String(bytes), String(info.size));
    if (
      resource.kind === "native" &&
      (process.platform === "win32" ? !path.endsWith(".exe") : (info.mode & 0o111) === 0)
    ) {
      throw invalid(
        "invalid",
        undefined,
        undefined,
        new Error(
          process.platform === "win32"
            ? `Native resource ${path} does not end with .exe`
            : `Native resource ${path} is missing execute permission (mode 0${(info.mode & 0o777).toString(8)})`,
        ),
      );
    }
    const hash = new Bun.CryptoHasher("sha256");
    const chunk = Buffer.allocUnsafe(Math.min(HASH_CHUNK_BYTES, Math.max(1, bytes)));
    let size = 0;
    while (true) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(chunk);
      if (!bytesRead) break;
      size += bytesRead;
      if (size > bytes) throw invalid("size-mismatch", String(bytes), String(size));
      hash.update(chunk.subarray(0, bytesRead));
    }
    if (size !== bytes) throw invalid("size-mismatch", String(bytes), String(size));
    const actualDigest = hash.digest("hex");
    if (actualDigest !== digest) throw invalid("sha256-mismatch", digest, actualDigest);
    signal.throwIfAborted();
    diagnostics.emit({
      level: "debug",
      component: "backend",
      event: "backend.resource.verified",
      path,
      resource,
      bytes: size,
      sha256: actualDigest,
    });
  } catch (error) {
    if (signal.aborted || error instanceof EmbeddingError) throw error;
    throw invalid("invalid", undefined, undefined, error);
  } finally {
    await file.close();
  }
}
