import type { ModelStatus } from "@lorelum/backend/protocol";
import type { OutputWriter } from "../output/protocol";

const guardedStreams = new WeakSet<object>();

function guardClosedPipe(writer: OutputWriter): void {
  if (typeof writer !== "object" || writer === null || guardedStreams.has(writer)) return;
  const emitter = writer as {
    on?: (event: string, listener: (error: unknown) => void) => unknown;
  };
  if (typeof emitter.on !== "function") return;
  guardedStreams.add(writer);
  emitter.on("error", (error: unknown) => {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (code === "EPIPE" || code === "ERR_STREAM_DESTROYED") return;
    throw error;
  });
}

/** Keep stdout's single-result contract; emit only changed phase, percent or retry attempt. */
export function createModelProgressReporter(writer: OutputWriter) {
  guardClosedPipe(writer);
  let previous = "";
  return (status: ModelStatus) => {
    const active =
      status.progress !== undefined
        ? { label: "model", progress: status.progress }
        : status.reranker?.progress !== undefined
          ? { label: "reranker", progress: status.reranker.progress }
          : undefined;
    if (!active) return;
    const { label, progress } = active;
    const percent =
      progress.totalBytes && progress.downloadedBytes !== undefined
        ? Math.floor((progress.downloadedBytes * 100) / progress.totalBytes)
        : undefined;
    const message = `${label}: ${progress.phase}${percent === undefined ? "" : ` ${percent}%`}${progress.attempt ? ` (attempt ${progress.attempt})` : ""}`;
    if (message !== previous) {
      try {
        writer.write(`${message}\n`);
      } catch {
        // Closed stderr must never abort shared model preparation polling.
      }
      previous = message;
    }
  };
}
