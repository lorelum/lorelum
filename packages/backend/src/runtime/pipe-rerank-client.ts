import type { Readable, Writable } from "node:stream";
import type { ModelDevice } from "../modules/embedding/model";
import { EmbeddingError } from "../modules/embedding/errors";
import { RERANKER_MODEL } from "../modules/reranker/model";

const FRAME_MAGIC_0 = 0x4c; // 'L'
const FRAME_MAGIC_1 = 0x45; // 'E'
const FRAME_HEADER_BYTES = 8;
const MAX_FRAME_BYTES = 64 * 1024 * 1024;

const OP_READY = 1;
const OP_ERROR = 4;
const OP_RERANK = 7;
const OP_SCORES = 8;

export interface PipeRerankReadyInfo {
  readonly device: ModelDevice;
  readonly maxContext: number;
}

export interface PipeRerankClient {
  waitReady(signal: AbortSignal): Promise<PipeRerankReadyInfo>;
  scoreBatch(query: string, docs: readonly string[], signal: AbortSignal): Promise<number[]>;
  dispose(): void;
}

interface Frame {
  readonly op: number;
  readonly payload: Buffer;
}

/** Framed binary stdio client for `lore-model --stdio --mode rerank`. */
export function createPipeRerankClient(stdin: Writable, stdout: Readable): PipeRerankClient {
  let chunks: Buffer[] = [];
  let bufferedBytes = 0;
  let closed = false;
  let nextReqId = 1;
  let pendingResolve: (() => void) | undefined;
  let pendingReject: ((error: Error) => void) | undefined;

  const notify = () => {
    const resolve = pendingResolve;
    pendingResolve = undefined;
    pendingReject = undefined;
    resolve?.();
  };

  const failWaiter = (error: Error) => {
    const reject = pendingReject;
    pendingResolve = undefined;
    pendingReject = undefined;
    reject?.(error);
  };

  const onData = (chunk: Buffer | string) => {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    if (buf.length === 0) return;
    chunks.push(buf);
    bufferedBytes += buf.length;
    notify();
  };

  const onClose = () => {
    closed = true;
    failWaiter(new EmbeddingError("embedding.failed"));
  };

  stdout.on("data", onData);
  stdout.once("end", onClose);
  stdout.once("close", onClose);
  stdout.once("error", onClose);

  function consume(n: number): Buffer {
    const first = chunks[0]!;
    if (first.length >= n) {
      bufferedBytes -= n;
      if (first.length === n) {
        chunks.shift();
        return first;
      }
      chunks[0] = first.subarray(n);
      return first.subarray(0, n);
    }
    const merged = Buffer.concat(chunks, bufferedBytes);
    const out = merged.subarray(0, n);
    const rest = merged.subarray(n);
    chunks = rest.length > 0 ? [rest] : [];
    bufferedBytes = rest.length;
    return out;
  }

  function waitForChunk(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(new EmbeddingError("embedding.deadline-exceeded"));
    if (closed) return Promise.reject(new EmbeddingError("embedding.failed"));
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        pendingResolve = undefined;
        pendingReject = undefined;
        reject(new EmbeddingError("embedding.deadline-exceeded"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      pendingResolve = () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      };
      pendingReject = (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      };
    });
  }

  async function readExact(n: number, signal: AbortSignal): Promise<Buffer> {
    while (true) {
      if (bufferedBytes >= n) return consume(n);
      // eslint-disable-next-line no-await-in-loop -- framed binary stream reads sequential chunks.
      await waitForChunk(signal);
    }
  }

  async function readFrame(signal: AbortSignal): Promise<Frame> {
    const header = await readExact(FRAME_HEADER_BYTES, signal);
    if (header[0] !== FRAME_MAGIC_0 || header[1] !== FRAME_MAGIC_1) {
      throw new EmbeddingError("embedding.failed");
    }
    const op = header[2]!;
    const length = header.readUInt32LE(4);
    if (length > MAX_FRAME_BYTES) {
      throw new EmbeddingError("embedding.failed");
    }
    const payload = length > 0 ? await readExact(length, signal) : Buffer.alloc(0);
    return { op, payload };
  }

  function writeRawFrame(frame: Buffer, signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      return Promise.reject(new EmbeddingError("embedding.deadline-exceeded"));
    }
    return new Promise((resolve, reject) => {
      if (closed || stdin.destroyed || stdin.writableEnded) {
        reject(new EmbeddingError("embedding.failed"));
        return;
      }
      let settled = false;
      const finish = (error?: Error | null) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        if (error) reject(error);
        else resolve();
      };
      const onAbort = () => finish(new EmbeddingError("embedding.deadline-exceeded"));
      signal.addEventListener("abort", onAbort, { once: true });
      stdin.write(frame, (error) => {
        finish(error ? new EmbeddingError("embedding.failed", { cause: error }) : undefined);
      });
    });
  }

  return {
    async waitReady(signal: AbortSignal): Promise<PipeRerankReadyInfo> {
      const frame = await readFrame(signal);
      if (frame.op !== OP_READY || frame.payload.length !== 9) {
        throw new EmbeddingError("embedding.failed");
      }
      const deviceCode = frame.payload[0];
      const dimensions = frame.payload.readUInt32LE(1);
      const maxContext = frame.payload.readUInt32LE(5);
      if ((deviceCode !== 0 && deviceCode !== 1) || dimensions !== 1 || maxContext < 4) {
        throw new EmbeddingError("embedding.failed");
      }
      return {
        device: deviceCode === 1 ? "metal" : "cpu",
        maxContext,
      };
    },

    async scoreBatch(
      query: string,
      docs: readonly string[],
      signal: AbortSignal,
    ): Promise<number[]> {
      if (docs.length === 0 || docs.length > RERANKER_MODEL.maxCandidates) {
        throw new EmbeddingError("embedding.input-invalid");
      }
      const reqId = nextReqId++;
      const queryBytes = Buffer.byteLength(query, "utf8");
      const docByteLengths = new Array<number>(docs.length);
      let payloadBytes = 12 + queryBytes;
      for (let i = 0; i < docs.length; i++) {
        const len = Buffer.byteLength(docs[i]!, "utf8");
        docByteLengths[i] = len;
        payloadBytes += 4 + len;
      }
      if (payloadBytes > MAX_FRAME_BYTES) throw new EmbeddingError("embedding.input-invalid");

      const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payloadBytes);
      frame[0] = FRAME_MAGIC_0;
      frame[1] = FRAME_MAGIC_1;
      frame[2] = OP_RERANK;
      frame[3] = 0;
      frame.writeUInt32LE(payloadBytes, 4);
      let offset = 8;
      frame.writeUInt32LE(reqId, offset);
      offset += 4;
      frame.writeUInt32LE(queryBytes, offset);
      offset += 4;
      if (queryBytes > 0) frame.write(query, offset, queryBytes, "utf8");
      offset += queryBytes;
      frame.writeUInt32LE(docs.length, offset);
      offset += 4;
      for (let i = 0; i < docs.length; i++) {
        const len = docByteLengths[i]!;
        frame.writeUInt32LE(len, offset);
        offset += 4;
        if (len > 0) frame.write(docs[i]!, offset, len, "utf8");
        offset += len;
      }

      await writeRawFrame(frame, signal);
      const response = await readFrame(signal);
      if (response.op === OP_ERROR) {
        throw new EmbeddingError("embedding.failed");
      }
      if (response.op !== OP_SCORES || response.payload.length < 8) {
        throw new EmbeddingError("embedding.failed");
      }
      const respReqId = response.payload.readUInt32LE(0);
      const count = response.payload.readUInt32LE(4);
      const expectedPayloadBytes = 8 + count * Float32Array.BYTES_PER_ELEMENT;
      if (
        respReqId !== reqId ||
        count !== docs.length ||
        response.payload.length !== expectedPayloadBytes
      ) {
        throw new EmbeddingError("embedding.failed");
      }

      const scores = new Array<number>(count);
      for (let i = 0; i < count; i++) {
        const value = response.payload.readFloatLE(8 + i * 4);
        if (!Number.isFinite(value)) throw new EmbeddingError("embedding.failed");
        scores[i] = value;
      }
      return scores;
    },

    dispose() {
      closed = true;
      stdout.off("data", onData);
      stdout.off("end", onClose);
      stdout.off("close", onClose);
      stdout.off("error", onClose);
      failWaiter(new EmbeddingError("embedding.not-loaded"));
    },
  };
}
