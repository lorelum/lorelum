import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { EffectivePractice } from "../../local-store";
import { canonicalizePractice } from "../../local-store/model";
import {
  createVectorExecution,
  hashEmbeddingText,
  resolveVectorRetrievalMethod,
  SEMANTIC_NORMALIZATION,
  VECTOR_RETRIEVAL_METHOD_IDS,
  type VectorEncodingIdentity,
} from "../semantic";
import { readSharedEmbeddingVectors, writeSharedEmbeddingVectors } from "./vector-cache";

const encodingId = "d".repeat(64);
const encoding: VectorEncodingIdentity = {
  encodingId,
  dimensions: 2,
  normalization: SEMANTIC_NORMALIZATION,
};
const methodIds = [...VECTOR_RETRIEVAL_METHOD_IDS];

function practice(id: string, text: string): EffectivePractice {
  return {
    practiceId: id,
    ...canonicalizePractice({
      id,
      title: text,
      stage: "implementation",
      tech_stack: ["typescript"],
      applies_when: "When caching document embeddings.",
      body: text,
    }),
    sources: [],
  };
}

async function withCache(run: (cache: string) => Promise<void>): Promise<void> {
  const cache = await mkdtemp(join(tmpdir(), "lorelum-vector-cache-"));
  try {
    await run(cache);
  } finally {
    await rm(cache, { recursive: true, force: true });
  }
}

test.each(methodIds)(
  "shared cache addresses inputs purely by text content rather than Practice-local keys (%s)",
  async (methodId) => {
    await withCache(async (cache) => {
      const execution = createVectorExecution(
        { encodingId, dimensions: 2 },
        resolveVectorRetrievalMethod(methodId),
      );
      const original = execution.method.documentProjection.project(
        practice("platform.first", "Original guidance."),
      );
      const changed = execution.method.documentProjection.project(
        practice("platform.first", "Revised guidance."),
      );
      const second = execution.method.documentProjection.project(
        practice("platform.second", "Separate guidance."),
      );
      const originalKeys = original.inputs.map((input) => input.inputKey);
      expect(changed.inputs.map((input) => input.inputKey)).toEqual(originalKeys);
      expect(second.inputs.map((input) => input.inputKey)).toEqual(originalKeys);

      await writeSharedEmbeddingVectors(
        cache,
        execution.profile,
        new Map(original.inputs.map((input) => [input.textDigest, new Float32Array([1, 0])])),
      );
      expect(
        (
          await readSharedEmbeddingVectors(
            cache,
            execution.profile,
            changed.inputs.map((input) => input.textDigest),
          )
        ).size,
      ).toBe(0);
      expect(
        (
          await readSharedEmbeddingVectors(
            cache,
            execution.profile,
            second.inputs.map((input) => input.textDigest),
          )
        ).size,
      ).toBe(0);

      await writeSharedEmbeddingVectors(
        cache,
        execution.profile,
        new Map(second.inputs.map((input) => [input.textDigest, new Float32Array([0, 1])])),
      );
      const firstVectors = await readSharedEmbeddingVectors(
        cache,
        execution.profile,
        original.inputs.map((input) => input.textDigest),
      );
      const secondVectors = await readSharedEmbeddingVectors(
        cache,
        execution.profile,
        second.inputs.map((input) => input.textDigest),
      );
      expect(original.inputs.map((input) => firstVectors.get(input.textDigest))).toEqual(
        original.inputs.map(() => new Float32Array([1, 0])),
      );
      expect(second.inputs.map((input) => secondVectors.get(input.textDigest))).toEqual(
        second.inputs.map(() => new Float32Array([0, 1])),
      );
    });
  },
);

test("shared cache reuses identical text vectors across methods and profiles under the same encoding contract", async () => {
  await withCache(async (cache) => {
    const single = createVectorExecution(
      { encodingId, dimensions: 2 },
      resolveVectorRetrievalMethod("single-vector"),
    );
    const multi = createVectorExecution(
      { encodingId, dimensions: 2 },
      resolveVectorRetrievalMethod("multi-view-vector"),
    );
    const sharedTextDigest = hashEmbeddingText("Shared canonical text chunk.");
    await writeSharedEmbeddingVectors(
      cache,
      single.profile,
      new Map([[sharedTextDigest, new Float32Array([0.6, 0.8])]]),
    );
    const reused = await readSharedEmbeddingVectors(cache, multi.profile, [sharedTextDigest]);
    expect(reused.get(sharedTextDigest)).toEqual(new Float32Array([0.6, 0.8]));
  });
});

test("shared cache strictly isolates vectors across encodingId and dimensions", async () => {
  await withCache(async (cache) => {
    const textDigest = hashEmbeddingText("Encoding-isolated text.");
    const otherEncoding: VectorEncodingIdentity = {
      encodingId: "e".repeat(64),
      dimensions: 2,
      normalization: SEMANTIC_NORMALIZATION,
    };
    const otherDimensions: VectorEncodingIdentity = {
      encodingId,
      dimensions: 4,
      normalization: SEMANTIC_NORMALIZATION,
    };
    await writeSharedEmbeddingVectors(
      cache,
      encoding,
      new Map([[textDigest, new Float32Array([1, 0])]]),
    );
    expect((await readSharedEmbeddingVectors(cache, otherEncoding, [textDigest])).size).toBe(0);
    expect((await readSharedEmbeddingVectors(cache, otherDimensions, [textDigest])).size).toBe(0);
    await writeSharedEmbeddingVectors(
      cache,
      otherEncoding,
      new Map([[textDigest, new Float32Array([0, 1])]]),
    );
    expect(
      (await readSharedEmbeddingVectors(cache, encoding, [textDigest])).get(textDigest),
    ).toEqual(new Float32Array([1, 0]));
    expect(
      (await readSharedEmbeddingVectors(cache, otherEncoding, [textDigest])).get(textDigest),
    ).toEqual(new Float32Array([0, 1]));
  });
});
