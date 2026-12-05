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

test("pipe client maps context-exceeded OP_ERROR to embedding.input-invalid and honors abort before write", async () => {
  const toChild = new PassThrough();
  const fromChild = new PassThrough();
  const client = createPipeEmbeddingClient(toChild, fromChild, 384);

  toChild.once("data", (raw: Buffer) => {
    const reqId = raw.readUInt32LE(8);
    const errPayload = Buffer.alloc(12);
    errPayload.writeUInt32LE(reqId, 0);
    errPayload.writeUInt32LE(5, 4); // LORE_EMBED_ERR_CONTEXT_EXCEEDED
    errPayload.writeUInt32LE(0, 8);
    fromChild.write(frame(4, errPayload));
  });

  await expect(
    client.encodeBatch("document", ["too long"], new AbortController().signal),
  ).rejects.toMatchObject({ code: "embedding.input-invalid" });

  const aborted = new AbortController();
  aborted.abort();
  await expect(client.encodeBatch("query", ["hello"], aborted.signal)).rejects.toMatchObject({
    code: "embedding.deadline-exceeded",
  });
  client.dispose();
});
