import { createHash } from "node:crypto";

import {
  assertEncodingContract,
  SEMANTIC_NORMALIZATION,
  type EncodingContract,
  type VectorEncodingIdentity,
} from "./encoding";
import type { VectorRetrievalMethod, VectorRetrievalMethodId } from "./methods/types";
import type { DocumentProjectionId } from "./projections/types";

const vectorExecutionBrand: unique symbol = Symbol("VectorExecution");

/**
 * Runtime profile combining:
 * - `profileId`: pure document-vector storage identity (`encodingId`, `dimensions`,
 *   `documentProjectionId`, `documentProjectionVersion`, `normalization`), used for
 *   persisted semantic index artifacts and compatibility checks;
 * - query-time execution metadata (`methodId`, `queryProjectionVersion`, `scoringVersion`),
 *   which never affects `profileId` or disk artifact identity.
 */
export interface EmbeddingProfile extends VectorEncodingIdentity {
  readonly profileId: string;
  readonly methodId: VectorRetrievalMethodId;
  readonly documentProjectionId: DocumentProjectionId;
  readonly documentProjectionVersion: number;
  readonly queryProjectionVersion: number;
  readonly scoringVersion: number;
}

export interface VectorExecution {
  readonly method: VectorRetrievalMethod;
  readonly profile: EmbeddingProfile;
  readonly [vectorExecutionBrand]: true;
}

/** Bind one encoding contract to a retrieval method while keeping storage identity orthogonal to query execution. */
export function createVectorExecution(
  encoding: EncodingContract,
  method: VectorRetrievalMethod,
): VectorExecution {
  assertEncodingContract(encoding);
  const { recipe: documentRecipe } = method.documentProjection;
  const { queryRecipe } = method;
  const storageIdentity = {
    encodingId: encoding.encodingId,
    dimensions: encoding.dimensions,
    documentProjectionId: documentRecipe.projectionId,
    documentProjectionVersion: documentRecipe.version,
    normalization: SEMANTIC_NORMALIZATION,
  };
  const profile: EmbeddingProfile = Object.freeze({
    encodingId: encoding.encodingId,
    dimensions: encoding.dimensions,
    normalization: SEMANTIC_NORMALIZATION,
    profileId: createHash("sha256").update(JSON.stringify(storageIdentity)).digest("hex"),
    methodId: queryRecipe.methodId,
    documentProjectionId: documentRecipe.projectionId,
    documentProjectionVersion: documentRecipe.version,
    queryProjectionVersion: queryRecipe.queryVersion,
    scoringVersion: queryRecipe.scoringVersion,
  });
  return Object.freeze({ method, profile, [vectorExecutionBrand]: true as const });
}
