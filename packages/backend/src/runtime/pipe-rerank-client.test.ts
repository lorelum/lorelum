import { PassThrough } from "node:stream";
import { expect, test } from "bun:test";
import { createPipeRerankClient } from "./pipe-rerank-client";

function makeFrame(op: number, payload: Buffer): Buffer {
  const frame = Buffer.alloc(8 + payload.length);
  frame[0] = 0x4c;
  frame[1] = 0x45;
  frame[2] = op;
  frame[3] = 0;
  frame.writeUInt32LE(payload.length, 4);
  payload.copy(frame, 8);
  return frame;
}

test("createPipeRerankClient decodes OP_READY and round-trips OP_RERANK / OP_SCORES", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const client = createPipeRerankClient(stdin, stdout);

  const readyPayload = Buffer.alloc(9);
  readyPayload[0] = 0; // cpu
  readyPayload.writeUInt32LE(1, 1);
  readyPayload.writeUInt32LE(512, 5);
  stdout.write(makeFrame(1, readyPayload));

  const ready = await client.waitReady(new AbortController().signal);
  expect(ready).toEqual({ device: "cpu", maxContext: 512 });

  const written: Buffer[] = [];
  stdin.on("data", (chunk: Buffer) => {
    written.push(chunk);
    const req = Buffer.concat(written);
    if (req.length >= 12) {
      const reqId = req.readUInt32LE(8);
      const scoresPayload = Buffer.alloc(8 + 2 * 4);
      scoresPayload.writeUInt32LE(reqId, 0);
      scoresPayload.writeUInt32LE(2, 4);
      scoresPayload.writeFloatLE(1.75, 8);
      scoresPayload.writeFloatLE(-6.25, 12);
      stdout.write(makeFrame(8, scoresPayload));
    }
  });

  const scores = await client.scoreBatch(
    "postgres timeout",
    ["doc a", "doc b"],
    new AbortController().signal,
  );
  expect(scores).toEqual([1.75, -6.25]);
  client.dispose();
});

test("createPipeRerankClient rejects non-finite scores", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const client = createPipeRerankClient(stdin, stdout);

  stdin.on("data", (chunk: Buffer) => {
    const reqId = chunk.readUInt32LE(8);
    const scoresPayload = Buffer.alloc(12);
    scoresPayload.writeUInt32LE(reqId, 0);
    scoresPayload.writeUInt32LE(1, 4);
    scoresPayload.writeFloatLE(Number.NaN, 8);
    stdout.write(makeFrame(8, scoresPayload));
  });

  await expect(client.scoreBatch("q", ["doc"], new AbortController().signal)).rejects.toThrow();
  client.dispose();
});
