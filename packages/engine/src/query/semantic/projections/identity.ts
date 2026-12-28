import { createHash } from "node:crypto";

import type { EffectivePractice } from "../../../local-store";
import { hashEmbeddingText } from "../encoding";
import type { EmbeddingInput, PracticeVectorProjection } from "../representation";
import type { DocumentProjectionRecipe } from "./types";

/**
 * Bind each projected input to both:
 * - `textDigest`: pure text identity for model-level shared vector caching, and
 * - `inputDigest`: document-projection-scoped identity for index/progress row integrity.
 */
export function createEmbeddingInput(
  recipe: DocumentProjectionRecipe,
  channel: string,
  ordinal: number,
  text: string,
): EmbeddingInput {
  const inputKey = `${channel}:${ordinal.toString().padStart(4, "0")}`;
  const textDigest = hashEmbeddingText(text);
  const inputDigest = createHash("sha256")
    .update(JSON.stringify([recipe.projectionId, recipe.version, inputKey, channel, ordinal, text]))
    .digest("hex");
  return Object.freeze({ inputKey, channel, ordinal, text, textDigest, inputDigest });
}

export function createPracticeVectorProjection(
  effective: EffectivePractice,
  inputs: readonly EmbeddingInput[],
): PracticeVectorProjection {
  return Object.freeze({
    practiceId: effective.practiceId,
    contentDigest: effective.contentDigest,
    inputs: Object.freeze(inputs),
  });
}
