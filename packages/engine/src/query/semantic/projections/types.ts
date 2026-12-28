import type { EffectivePractice } from "../../../local-store";
import type { PracticeVectorProjection } from "../representation";

export type DocumentProjectionId = "single-vector" | "multi-view-vector";

/** Storage-layer recipe identifying how canonical Practices are projected into document inputs. */
export interface DocumentProjectionRecipe {
  readonly projectionId: DocumentProjectionId;
  readonly version: number;
}

/**
 * Reusable document projection decoupled from query projection and scoring.
 * Multiple retrieval methods sharing one DocumentProjection share the same semantic index artifact.
 */
export interface DocumentProjection {
  readonly recipe: DocumentProjectionRecipe;
  project(practice: EffectivePractice): PracticeVectorProjection;
}
