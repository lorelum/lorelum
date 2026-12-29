import { lstat, open, rename, stat } from "node:fs/promises";
import { join } from "node:path";
import type { LogEmitter } from "@lorelum/log";
import type { ResolvedEmbeddingConfig } from "../config/embedding";
import { downloadFile, DownloadError } from "../download/file";
import { EmbeddingError } from "../modules/embedding/errors";
import { EMBEDDING_MODEL } from "../modules/embedding/model";
import type { ModelProgress } from "../modules/embedding/dto";
import { verifyResource } from "../runtime/resource-integrity";
import { assertPrivateFile, hasCode } from "../runtime/runtime-state";
import { withStartupLock } from "../runtime/startup-lock";

interface ModelArtifact {
  readonly bytes: number;
  readonly sha256: string;
}
export interface PreparableModelConfig {
  readonly modelPath?: string | undefined;
  readonly cacheDirectory: string;
  readonly download: ResolvedEmbeddingConfig["download"];
}

/** Owns the fixed model cache; transport does not choose paths, trust or lifecycle state. */
export async function prepareModel(
  config: PreparableModelConfig,
  signal: AbortSignal,
  progress: (value: ModelProgress) => void,
  dependencies: {
    artifact?: ModelArtifact;
    download?: typeof downloadFile;
    diagnostics?: LogEmitter;
    modelPathLabel?: "embedding.modelPath" | "reranker.modelPath";
  } = {},
): Promise<string> {
  const artifact = dependencies.artifact ?? EMBEDDING_MODEL;
  const modelPathLabel = dependencies.modelPathLabel ?? "embedding.modelPath";
  const verify = async (path: string) => {
    progress({ phase: "verifying" });
    const file = config.modelPath
      ? modelPathLabel
      : path.endsWith(".part")
        ? "model.gguf.part"
        : "model.gguf";
    try {
      await verifyResource(
        path,
        artifact.bytes,
        artifact.sha256,
        signal,
        { kind: "model", file },
        dependencies.diagnostics,
      );
    } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof EmbeddingError) throw error;
      throw new EmbeddingError(
        "embedding.resource-invalid",
        { cause: error },
        {
          kind: "model",
          file,
          check: "invalid",
        },
      );
    }
    signal.throwIfAborted();
    return path;
  };
  if (config.modelPath) return verify(config.modelPath);
  const directory = join(config.cacheDirectory, artifact.sha256);
  const destination = join(directory, "model.gguf");
  // Do not create a cache just to report a missing source or disabled download.
  const cached = await lstat(destination).then(
    () => true,
    (error: unknown) => !hasCode(error, "ENOENT"),
  );
  if (cached) return verify(destination);
  if (!config.download.enabled) throw new EmbeddingError("embedding.not-configured");
  signal.throwIfAborted();
  // Reuse the existing crash-released SQLite writer lock; never create a PID lock protocol.
  return withStartupLock(directory, 0, async () => {
    signal.throwIfAborted();
    const publishedByAnotherWriter = await lstat(destination).then(
      () => true,
      (error: unknown) => !hasCode(error, "ENOENT"),
    );
    if (publishedByAnotherWriter) return verify(destination);
    const partial = `${destination}.part`;
    signal.throwIfAborted();
    if (!(await assertPrivateFile(partial))) {
      const file = await open(partial, "wx", 0o600);
      await file.close();
    }
    const size = (await stat(partial)).size;
    if (size > artifact.bytes) {
      const resource = {
        kind: "model",
        file: "model.gguf.part",
        check: "size-mismatch",
        expected: String(artifact.bytes),
        actual: String(size),
      } as const;
      dependencies.diagnostics?.emit({
        level: "debug",
        component: "backend",
        event: "backend.resource.failed",
        path: partial,
        resource,
      });
      throw new EmbeddingError("embedding.resource-invalid", undefined, resource);
    }
    if (size < artifact.bytes) {
      try {
        await (dependencies.download ?? downloadFile)({
          ...config.download,
          url: config.download.url,
          destination: partial,
          bytes: artifact.bytes,
          signal,
          onProgress: (value) => progress({ phase: "downloading", ...value }),
        });
      } catch (error) {
        if (signal.aborted) throw error;
        if (error instanceof DownloadError) {
          const code =
            error.reason === "stalled"
              ? "embedding.download-stalled"
              : error.reason === "range-unsupported"
                ? "embedding.download-range-unsupported"
                : "embedding.download-failed";
          dependencies.diagnostics?.emit({
            time: new Date().toISOString(),
            level: "warn",
            component: "backend",
            event: "backend.download.failed",
            code,
            reason: error.reason,
            error,
          });
          throw new EmbeddingError(code, { cause: error });
        }
        throw error;
      }
    }
    await verify(partial);
    signal.throwIfAborted();
    await rename(partial, destination);
    return destination;
  }).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "backend.deadline-exceeded")
      throw new EmbeddingError("embedding.busy");
    throw error;
  });
}
