import { SemanticIndexError, SemanticIndexQueryError } from "./errors";
import type { QueryVector } from "./representation";

const L2_NORMALIZATION_TOLERANCE = 0.001;

export function encodeVectorBlob(vector: Float32Array): Buffer {
  return Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
}

/** Zero-copy Float32Array view when 4-byte aligned, single-copy fallback otherwise. */
export function decodeVectorView(value: unknown, dimensions: number): Float32Array {
  const expectedBytes = dimensions * Float32Array.BYTES_PER_ELEMENT;
  if (!(value instanceof Uint8Array) || value.byteLength !== expectedBytes) {
    throw new SemanticIndexError("Semantic index vector blob is invalid");
  }
  if (value.byteOffset % Float32Array.BYTES_PER_ELEMENT === 0) {
    return new Float32Array(value.buffer, value.byteOffset, dimensions);
  }
  const copy = value.buffer.slice(value.byteOffset, value.byteOffset + expectedBytes);
  return new Float32Array(copy);
}

/** Validate finite + L2-normalized Float32Array in place without allocating. */
export function isNormalizedFloat32Vector(vector: Float32Array, dimensions: number): boolean {
  if (vector.length !== dimensions) return false;
  let squaredLength = 0;
  for (let i = 0; i < vector.length; i++) {
    const coordinate = vector[i]!;
    if (!Number.isFinite(coordinate)) return false;
    squaredLength += coordinate * coordinate;
  }
  return Math.abs(Math.sqrt(squaredLength) - 1) < L2_NORMALIZATION_TOLERANCE;
}

/** Strict assertion variant used at semantic index publication and integrity audit boundaries. */
export function assertNormalizedFloat32Vector(vector: Float32Array, dimensions: number): void {
  if (vector.length !== dimensions) {
    throw new SemanticIndexError("Semantic index vector blob is invalid");
  }
  let squaredLength = 0;
  for (let i = 0; i < vector.length; i++) {
    const item = vector[i]!;
    if (!Number.isFinite(item)) throw new SemanticIndexError("Semantic index vector is not finite");
    squaredLength += item * item;
  }
  if (Math.abs(Math.sqrt(squaredLength) - 1) >= L2_NORMALIZATION_TOLERANCE) {
    throw new SemanticIndexError("Semantic index vector is not L2-normalized");
  }
}

export function dotProduct(left: Float32Array, right: Float32Array): number {
  if (left.length !== right.length) {
    throw new SemanticIndexQueryError("Semantic vector dimensions are invalid");
  }
  let score = 0;
  for (let index = 0; index < left.length; index += 1) score += left[index]! * right[index]!;
  if (!Number.isFinite(score))
    throw new SemanticIndexQueryError("Semantic similarity is not finite");
  return score;
}

/** Validate once per request before preparing a scorer. */
export function validateQueryVectors(queries: readonly QueryVector[], dimensions: number): number {
  if (!Number.isSafeInteger(dimensions) || dimensions < 1 || queries.length === 0) {
    throw new SemanticIndexQueryError("Semantic query has invalid vector dimensions or no inputs");
  }
  const keys = new Set<string>();
  let total = 0;
  for (const query of queries) {
    if (
      !query.inputKey ||
      keys.has(query.inputKey) ||
      query.embedding.length !== dimensions ||
      !Number.isFinite(query.weight) ||
      query.weight < 0
    ) {
      throw new SemanticIndexQueryError("Semantic query vector input is invalid");
    }
    // Scorer preparation also accepts direct query vectors; reject non-finite
    // components here without repeating the native boundary's L2 validation.
    for (const value of query.embedding) {
      if (!Number.isFinite(value)) {
        throw new SemanticIndexQueryError("Semantic query vector is not finite");
      }
    }
    keys.add(query.inputKey);
    total += query.weight;
  }
  if (!(total > 0) || !Number.isFinite(total)) {
    throw new SemanticIndexQueryError("Semantic query vector weights have no finite positive mass");
  }
  return total;
}
