import { expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { createPipeEmbeddingClient } from "./pipe-embedding-client";

function frame(op: number, payload: Buffer): Buffer {
  const out = Buffer.alloc(8 + payload.length);
  out[0] = 0x4c;
  out[1] = 0x45;
  out[2] = op;
  out[3] = 0;
  out.writeUInt32LE(payload.length, 4);
  payload.copy(out, 8);
  return out;
}

function unitVectorBytes(dims = 384): Buffer {
  const floats = new Float32Array(dims);
  floats[0] = 1;
  return Buffer.from(floats.buffer);
}

test("pipe client parses OP_READY device and decodes batched OP_VECTORS", async () => {
  const toChild = new PassThrough();
  const fromChild = new PassThrough();
  const client = createPipeEmbeddingClient(toChild, fromChild, 384);

  // Ready handshake reporting Metal (device_code = 1)
  const readyPayload = Buffer.alloc(9);
  readyPayload[0] = 1;
  readyPayload.writeUInt32LE(384, 1);
  readyPayload.writeUInt32LE(32768, 5);
  fromChild.write(frame(1, readyPayload));

  const ready = await client.waitReady(new AbortController().signal);
  expect(ready).toEqual({ device: "metal", dimensions: 384, maxContext: 32768 });

  // Echo valid unit vectors for a 2-doc batch
  toChild.once("data", (raw: Buffer) => {
    const reqId = raw.readUInt32LE(8);
    const kind = raw[12];
    const count = raw.readUInt32LE(13);
    expect(kind).toBe(1);
    expect(count).toBe(2);
    const hdr = Buffer.alloc(12);
    hdr.writeUInt32LE(reqId, 0);
    hdr.writeUInt32LE(2, 4);
    hdr.writeUInt32LE(384, 8);
    const resp = frame(3, Buffer.concat([hdr, unitVectorBytes(384), unitVectorBytes(384)]));
    // Feed in fragmented chunks to verify stream reassembly.
    fromChild.write(resp.subarray(0, 5));
    fromChild.write(resp.subarray(5, 19));
    fromChild.write(resp.subarray(19));
  });

  const vectors = await client.encodeBatch(
    "document",
    ["alpha", "beta"],
    new AbortController().signal,
  );
  expect(vectors).toHaveLength(2);
  expect(vectors[0]![0]).toBe(1);
  expect(vectors[1]![0]).toBe(1);
  client.dispose();
});

test("pipe client rejects non-unit vectors and protocol errors", async () => {
  const toChild = new PassThrough();
  const fromChild = new PassThrough();
  const client = createPipeEmbeddingClient(toChild, fromChild, 384);

  toChild.once("data", (raw: Buffer) => {
    const reqId = raw.readUInt32LE(8);
    const hdr = Buffer.alloc(12);
    hdr.writeUInt32LE(reqId, 0);
    hdr.writeUInt32LE(1, 4);
    hdr.writeUInt32LE(384, 8);
    const bad = Buffer.alloc(384 * 4); // all zeros -> norm 0 != 1
    fromChild.write(frame(3, Buffer.concat([hdr, bad])));
  });

  await expect(
    client.encodeBatch("query", ["hello"], new AbortController().signal),
  ).rejects.toMatchObject({ code: "embedding.failed" });
  client.dispose();
});

test("pipe client maps a bounded context error without echoing the native payload", async () => {
  const toChild = new PassThrough();
  const fromChild = new PassThrough();
  const client = createPipeEmbeddingClient(toChild, fromChild, 384);

  toChild.once("data", (raw: Buffer) => {
    const reqId = raw.readUInt32LE(8);
    const body = "4097 4096";
    const errPayload = Buffer.alloc(12 + body.length);
    errPayload.writeUInt32LE(reqId, 0);
    errPayload.writeUInt32LE(6, 4); // LORE_EMBED_ERR_CONTEXT
    errPayload.writeUInt32LE(body.length, 8);
    errPayload.write(body, 12);
    fromChild.write(frame(4, errPayload));
  });

  await expect(
    client.encodeBatch("document", ["too long"], new AbortController().signal),
  ).rejects.toMatchObject({
    code: "embedding.input-too-long",
    message: "The embedding input has 4097 tokens; the runtime limit is 4096 tokens.",
  });
  client.dispose();
});

test.each([
  { body: "4097 4096\n", lengthDelta: 0 },
  { body: "04097 4096", lengthDelta: 0 },
  { body: "4096 4096", lengthDelta: 0 },
  { body: "4097 4096", lengthDelta: -1 },
  { body: "private data", lengthDelta: 0 },
])(
  "treats malformed native context details as a runtime failure: %j",
  async ({ body, lengthDelta }) => {
    const toChild = new PassThrough();
    const fromChild = new PassThrough();
    const client = createPipeEmbeddingClient(toChild, fromChild, 384);
    toChild.once("data", (raw: Buffer) => {
      const errPayload = Buffer.alloc(12 + body.length);
      errPayload.writeUInt32LE(raw.readUInt32LE(8), 0);
      errPayload.writeUInt32LE(6, 4);
      errPayload.writeUInt32LE(body.length + lengthDelta, 8);
      errPayload.write(body, 12);
      fromChild.write(frame(4, errPayload));
    });

    await expect(
      client.encodeBatch("document", ["private input"], new AbortController().signal),
    ).rejects.toMatchObject({
      code: "embedding.failed",
      message: "The embedding runtime failed; explicitly load it again after cleanup.",
    });
    client.dispose();
  },
);

test("aborted encoding fails before writing a pipe request", async () => {
  const toChild = new PassThrough();
  const fromChild = new PassThrough();
  const client = createPipeEmbeddingClient(toChild, fromChild, 384);
  let wrote = false;
  toChild.on("data", () => {
    wrote = true;
  });
  const aborted = new AbortController();
  aborted.abort();
  await expect(client.encodeBatch("query", ["hello"], aborted.signal)).rejects.toMatchObject({
    code: "embedding.deadline-exceeded",
  });
  expect(wrote).toBe(false);
  client.dispose();
});

test("pipe client decodes OP_READY cuda device code and rejects unknown codes", async () => {
  const toChild = new PassThrough();
  const fromChild = new PassThrough();
  const client = createPipeEmbeddingClient(toChild, fromChild, 384);

  const cudaReady = Buffer.alloc(9);
  cudaReady[0] = 2;
  cudaReady.writeUInt32LE(384, 1);
  cudaReady.writeUInt32LE(4096, 5);
  fromChild.write(frame(1, cudaReady));

  const ready = await client.waitReady(new AbortController().signal);
  expect(ready).toEqual({ device: "cuda", dimensions: 384, maxContext: 4096 });
  client.dispose();

  const toChildBad = new PassThrough();
  const fromChildBad = new PassThrough();
  const badClient = createPipeEmbeddingClient(toChildBad, fromChildBad, 384);
  const badReady = Buffer.alloc(9);
  badReady[0] = 3;
  badReady.writeUInt32LE(384, 1);
  badReady.writeUInt32LE(4096, 5);
  fromChildBad.write(frame(1, badReady));

  await expect(badClient.waitReady(new AbortController().signal)).rejects.toMatchObject({
    code: "embedding.failed",
  });
  badClient.dispose();

  const toChildErr = new PassThrough();
  const fromChildErr = new PassThrough();
  const errClient = createPipeEmbeddingClient(toChildErr, fromChildErr, 384);
  const detail = "CUDA compute capability 6.1 is below required 7.5 (sm_75)";
  const errPayload = Buffer.alloc(12 + Buffer.byteLength(detail, "utf8"));
  errPayload.writeUInt32LE(0, 0);
  errPayload.writeUInt32LE(4, 4); // LORE_EMBED_ERR_BACKEND
  errPayload.writeUInt32LE(Buffer.byteLength(detail, "utf8"), 8);
  errPayload.write(detail, 12, "utf8");
  fromChildErr.write(frame(4, errPayload));

  let caught: unknown;
  try {
    await errClient.waitReady(new AbortController().signal);
  } catch (error) {
    caught = error;
  }
  expect(caught).toMatchObject({ code: "embedding.failed" });
  expect((caught as Error).cause).toBeInstanceOf(Error);
  expect(((caught as Error).cause as Error).message).toBe(detail);
  errClient.dispose();
});

test("pipe client preserves native backend error detail as Error.cause during encodeBatch", async () => {
  const toChild = new PassThrough();
  const fromChild = new PassThrough();
  const client = createPipeEmbeddingClient(toChild, fromChild, 384);
  const detail = "cuStreamSynchronize failed: CUDA_ERROR_OUT_OF_MEMORY";

  toChild.once("data", (raw: Buffer) => {
    const reqId = raw.readUInt32LE(8);
    const bytes = Buffer.byteLength(detail, "utf8");
    const errPayload = Buffer.alloc(12 + bytes);
    errPayload.writeUInt32LE(reqId, 0);
    errPayload.writeUInt32LE(4, 4); // LORE_EMBED_ERR_BACKEND
    errPayload.writeUInt32LE(bytes, 8);
    errPayload.write(detail, 12, "utf8");
    fromChild.write(frame(4, errPayload));
  });

  let caught: unknown;
  try {
    await client.encodeBatch("document", ["alpha"], new AbortController().signal);
  } catch (error) {
    caught = error;
  }
  expect(caught).toMatchObject({
    code: "embedding.failed",
    message: "The embedding runtime failed; explicitly load it again after cleanup.",
  });
  expect((caught as Error).cause).toBeInstanceOf(Error);
  expect(((caught as Error).cause as Error).message).toBe(detail);
  client.dispose();
});
