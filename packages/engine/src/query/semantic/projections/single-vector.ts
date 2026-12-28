import type { EffectivePractice } from "../../../local-store";
import type { PracticeVectorProjection } from "../representation";
import { createEmbeddingInput, createPracticeVectorProjection } from "./identity";
import type { DocumentProjection, DocumentProjectionRecipe } from "./types";

export const singleVectorDocumentProjectionRecipe: DocumentProjectionRecipe = Object.freeze({
  projectionId: "single-vector",
  version: 1,
});

/** The original full-text vector document projection, including labels, IDs and field order. */
export function projectSingleVectorDocument(
  effective: EffectivePractice,
  recipe: DocumentProjectionRecipe = singleVectorDocumentProjectionRecipe,
): PracticeVectorProjection {
  const { practice } = effective;
  const antiPatterns =
    practice.anti_patterns
      ?.map((antiPattern) => [antiPattern.id, antiPattern.name, antiPattern.description].join("\n"))
      .join("\n\n") ?? "";
  const text = [
    `Practice: ${practice.id}`,
    `Title: ${practice.title}`,
    `Applies when: ${practice.applies_when}`,
    `Tech stack: ${practice.tech_stack.join(", ")}`,
    `Stage: ${practice.stage}`,
    antiPatterns.length > 0 ? `Anti-patterns:\n${antiPatterns}` : "",
    practice.body ? `Guidance:\n${practice.body}` : "",
  ]
    .filter((value) => value.length > 0)
    .join("\n\n");
  return createPracticeVectorProjection(effective, [createEmbeddingInput(recipe, "full", 0, text)]);
}

export const singleVectorDocumentProjection: DocumentProjection = Object.freeze<DocumentProjection>(
  {
    recipe: singleVectorDocumentProjectionRecipe,
    project: (practice) =>
      projectSingleVectorDocument(practice, singleVectorDocumentProjectionRecipe),
  },
);
