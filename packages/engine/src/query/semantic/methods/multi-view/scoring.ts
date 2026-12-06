import { SemanticIndexQueryError } from "../../errors";
import type { DocumentVector, QueryVector } from "../../representation";
import { dotProduct, validateQueryVectors } from "../../vector";
import type { VectorPracticeScorer } from "../types";

export const MULTI_VIEW_BODY_EVIDENCE_MIX = 0.5;

function validateDocument(vectors: readonly DocumentVector[], dimensions: number): void {
  if (vectors.length === 0) throw new SemanticIndexQueryError("Multi-view Practice has no inputs");
  for (const vector of vectors) {
    if (
      (vector.channel !== "task-card" && vector.channel !== "body") ||
      !Number.isSafeInteger(vector.ordinal) ||
      vector.ordinal < 0 ||
      vector.embedding.length !== dimensions
    ) {
      throw new SemanticIndexQueryError("Multi-view Practice has an invalid input representation");
    }
  }
}

/** One scorer per query; score uses only local scalar accumulators. */
export function prepareMultiViewScorer(
  queries: readonly QueryVector[],
  dimensions: number,
): VectorPracticeScorer {
  const totalWeight = validateQueryVectors(queries, dimensions);
  return {
    score(vectors) {
      validateDocument(vectors, dimensions);
      let weightedTotal = 0;
      for (const query of queries) {
        let taskMaximum = Number.NEGATIVE_INFINITY;
        let bodyMaximum = Number.NEGATIVE_INFINITY;
        let bodySum = 0;
        let bodyCount = 0;
        for (const vector of vectors) {
          const similarity = dotProduct(query.embedding, vector.embedding);
          if (vector.channel === "task-card") {
            if (similarity > taskMaximum) taskMaximum = similarity;
          } else {
            if (similarity > bodyMaximum) bodyMaximum = similarity;
            bodySum += similarity;
            bodyCount += 1;
          }
        }
        let sum = 0;
        let count = 0;
        if (taskMaximum !== Number.NEGATIVE_INFINITY) {
          sum += taskMaximum;
          count += 1;
        }
        if (bodyCount > 0) {
          sum +=
            MULTI_VIEW_BODY_EVIDENCE_MIX * bodyMaximum +
            ((1 - MULTI_VIEW_BODY_EVIDENCE_MIX) * bodySum) / bodyCount;
          count += 1;
        }
        weightedTotal += (query.weight * sum) / count;
      }
      return weightedTotal / totalWeight;
    },
  };
}
