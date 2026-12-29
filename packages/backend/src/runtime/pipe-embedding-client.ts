import type { Readable, Writable } from "node:stream";
import { EMBEDDING_MODEL, type ModelDevice } from "../modules/embedding/model";
import { EmbeddingError, embeddingInputTooLongError } from "../modules/embedding/errors";

const FRAME_MAGIC_0 = 0x4c; // 'L'
const FRAME_MAGIC_1 = 0x45; // 'E'
const FRAME_HEADER_BYTES = 8;
const MAX_FRAME_BYTES = 64 * 1024 * 1024;

const OP_READY = 1;
const OP_ENCODE = 2;
const OP_VECTORS = 3;
const OP_ERROR = 4;
const OP_PREPARE_NPU = 7;
const OP_NPU_READY = 8;
const OP_NPU_UNAVAILABLE = 9;

export interface PipeReadyInfo {
  readonly device: ModelDevice;
  readonly dimensions: number;
  readonly maxContext: number;
}

export interface PipeEmbeddingClient {
  readonly npuReady?: boolean;
  prepareNpu?(signal: AbortSignal): Promise<boolean>;
  waitReady(signal: AbortSignal): Promise<PipeReadyInfo>;
  encodeBatch(
    kind: "query" | "document" | "hybrid",
    inputs: readonly string[],
    signal: AbortSignal,
  ): Promise<number[][]>;
  dispose(): void;
}

interface Frame {
  readonly op: number;
  readonly payload: Buffer;
}

function validateUnitVector(floats: Float32Array, offset: number, dims: number): number[] {
  const vector = new Array<number>(dims);
  let squared = 0;
  for (let i = 0; i < dims; i++) {
    const v = floats[offset + i]!;
    if (!Number.isFinite(v)) throw new EmbeddingError("embedding.failed");
    vector[i] = v;
    squared += v * v;
  }
  if (Math.abs(Math.sqrt(squared) - 1) >= 0.001) {
    throw new EmbeddingError("embedding.failed");
  }
  return vector;
}

/** Framed binary stdio client for the in-repo `lore-embed` native sidecar. */
export function createPipeEmbeddingClient(
  stdin: Writable,
  stdout: Readable,
  expectedDimensions = EMBEDDING_MODEL.dimensions,
): PipeEmbeddingClient {
  let chunks: Buffer[] = [];
  let bufferedBytes = 0;
  let closed = false;
  let npuReady = false;
  let prepared: ((ready: boolean) => void) | undefined;
  let readingPayload = false;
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
    consumeNotifications();
    notify();
  };

  function close(error: EmbeddingError) {
    closed = true;
    npuReady = false;
    prepared?.(false);
    prepared = undefined;
    failWaiter(error);
  }
  const onClose = () => close(new EmbeddingError("embedding.failed"));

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

  // Notification frames may arrive between ordinary responses, never inside a payload.
  function consumeNotifications() {
    if (readingPayload) return;
    while (bufferedBytes >= FRAME_HEADER_BYTES) {
      const head =
        chunks[0]!.length >= FRAME_HEADER_BYTES
          ? chunks[0]!
          : Buffer.concat(chunks, FRAME_HEADER_BYTES);
      const op = head[2];
      if (
        head[0] !== FRAME_MAGIC_0 ||
        head[1] !== FRAME_MAGIC_1 ||
        (op !== OP_NPU_READY && op !== OP_NPU_UNAVAILABLE) ||
        head.readUInt32LE(4) !== 0
      )
        return;
      consume(FRAME_HEADER_BYTES);
      npuReady = op === OP_NPU_READY;
      prepared?.(npuReady);
      prepared = undefined;
    }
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

  async function readExact(n: number, signal: AbortSignal, header = false): Promise<Buffer> {
    while (true) {
      if (bufferedBytes >= n) {
        if (header) readingPayload = true;
        return consume(n);
      }
      // eslint-disable-next-line no-await-in-loop -- framed binary stream reads sequential chunks.
      await waitForChunk(signal);
    }
  }

  async function readFrame(signal: AbortSignal): Promise<Frame> {
    const header = await readExact(FRAME_HEADER_BYTES, signal, true);
    if (header[0] !== FRAME_MAGIC_0 || header[1] !== FRAME_MAGIC_1) {
      throw new EmbeddingError("embedding.failed");
    }
    const op = header[2]!;
    const length = header.readUInt32LE(4);
    if (length > MAX_FRAME_BYTES) {
      throw new EmbeddingError("embedding.failed");
    }
    const payload = length > 0 ? await readExact(length, signal) : Buffer.alloc(0);
    readingPayload = false;
    consumeNotifications();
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
    get npuReady() {
      return npuReady;
    },
    async prepareNpu(signal) {
      if (npuReady) return true;
      const { promise, resolve } = Promise.withResolvers<boolean>();
      prepared = resolve;
      const cancel = () => resolve(false);
      signal.addEventListener("abort", cancel, { once: true });
      try {
        await writeRawFrame(
          Buffer.from([FRAME_MAGIC_0, FRAME_MAGIC_1, OP_PREPARE_NPU, 0, 0, 0, 0, 0]),
          signal,
        );
        return await promise;
      } finally {
        signal.removeEventListener("abort", cancel);
        if (prepared === resolve) prepared = undefined;
      }
    },
    async waitReady(signal: AbortSignal): Promise<PipeReadyInfo> {
      const frame = await readFrame(signal);
      if (frame.op !== OP_READY || frame.payload.length !== 9) {
        throw new EmbeddingError("embedding.failed");
      }
      const deviceCode = frame.payload[0];
      const dimensions = frame.payload.readUInt32LE(1);
      const maxContext = frame.payload.readUInt32LE(5);
      if ((deviceCode !== 0 && deviceCode !== 1) || dimensions !== expectedDimensions) {
        throw new EmbeddingError("embedding.failed");
      }
      return {
        device: deviceCode === 1 ? "metal" : "cpu",
        dimensions,
        maxContext,
      };
    },

    async encodeBatch(
      kind: "query" | "document" | "hybrid",
      inputs: readonly string[],
      signal: AbortSignal,
    ): Promise<number[][]> {
      if (inputs.length === 0) throw new EmbeddingError("embedding.input-invalid");
      const reqId = nextReqId++;
      const byteLengths = new Array<number>(inputs.length);
      let payloadBytes = 9;
      for (let i = 0; i < inputs.length; i++) {
        const len = Buffer.byteLength(inputs[i]!, "utf8");
        byteLengths[i] = len;
        payloadBytes += 4 + len;
      }
      if (payloadBytes > MAX_FRAME_BYTES) throw new EmbeddingError("embedding.input-invalid");

      const frame = Buffer.allocUnsafe(FRAME_HEADER_BYTES + payloadBytes);
      frame[0] = FRAME_MAGIC_0;
      frame[1] = FRAME_MAGIC_1;
      frame[2] = OP_ENCODE;
      frame[3] = 0;
      frame.writeUInt32LE(payloadBytes, 4);
      frame.writeUInt32LE(reqId, 8);
      frame[12] = kind === "query" ? 0 : kind === "hybrid" ? 2 : 1;
      frame.writeUInt32LE(inputs.length, 13);
      let offset = 17;
      for (let i = 0; i < inputs.length; i++) {
        const len = byteLengths[i]!;
        frame.writeUInt32LE(len, offset);
        offset += 4;
        if (len > 0) frame.write(inputs[i]!, offset, len, "utf8");
        offset += len;
      }

      await writeRawFrame(frame, signal);
      const response = await readFrame(signal);
      if (response.op === OP_ERROR) {
        const errorPayload = response.payload;
        if (
          errorPayload.length >= 12 &&
          errorPayload.readUInt32LE(0) === reqId &&
          errorPayload.readUInt32LE(8) === errorPayload.length - 12
        ) {
          const errCode = errorPayload.readUInt32LE(4);
          // Only a complete, correlated backend error proves the pipe is still synchronized.
          if (kind === "hybrid" && errCode === 4) throw new EmbeddingError("embedding.npu-failed");
          // 1=INVALID_ARG, 5=TOKENIZE, 6=CONTEXT (lore_embed_status in lore_embed.h)
          if (errCode === 1 || errCode === 5) {
            throw new EmbeddingError("embedding.input-invalid");
          }
          if (errCode === 6 && errorPayload.length <= 12 + 31) {
            // Strict decimal token count and uint32 capacity emitted by the native tokenizer check.
            const body = errorPayload.toString("latin1", 12);
            const fields = /^([1-9][0-9]*) ([1-9][0-9]*)$/.exec(body);
            if (fields?.[0] === body) {
              const error = embeddingInputTooLongError(Number(fields[1]), Number(fields[2]));
              if (error) throw error;
            }
          }
        }
        throw new EmbeddingError("embedding.failed");
      }
      if (response.op !== OP_VECTORS || response.payload.length < 12) {
        throw new EmbeddingError("embedding.failed");
      }
      const respReqId = response.payload.readUInt32LE(0);
      const count = response.payload.readUInt32LE(4);
      const dims = response.payload.readUInt32LE(8);
      const expectedPayloadBytes = 12 + count * dims * Float32Array.BYTES_PER_ELEMENT;
      if (
        respReqId !== reqId ||
        count !== inputs.length ||
        dims !== expectedDimensions ||
        response.payload.length !== expectedPayloadBytes
      ) {
        throw new EmbeddingError("embedding.failed");
      }

      // Copy into an aligned Float32Array if byteOffset is not 4-byte aligned.
      const byteOffset = response.payload.byteOffset + 12;
      const byteLength = count * dims * Float32Array.BYTES_PER_ELEMENT;
      const floats =
        byteOffset % 4 === 0
          ? new Float32Array(response.payload.buffer, byteOffset, count * dims)
          : new Float32Array(response.payload.buffer.slice(byteOffset, byteOffset + byteLength));

      const vectors: number[][] = new Array(count);
      for (let i = 0; i < count; i++) {
        vectors[i] = validateUnitVector(floats, i * dims, dims);
      }
      return vectors;
    },

    dispose() {
      close(new EmbeddingError("embedding.not-loaded"));
      stdout.off("data", onData);
      stdout.off("end", onClose);
      stdout.off("close", onClose);
      stdout.off("error", onClose);
    },
  };
}
