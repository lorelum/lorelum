import { singleVectorDocumentProjection } from "../../projections/single-vector";
import type { QueryExecutionRecipe, VectorRetrievalMethod } from "../types";
import { prepareSingleVectorScorer } from "./scoring";

export const singleVectorQueryRecipe: QueryExecutionRecipe = Object.freeze({
  methodId: "single-vector",
  queryVersion: 1,
  scoringVersion: 1,
});

export const singleVectorMethod = Object.freeze<VectorRetrievalMethod>({
  methodId: singleVectorQueryRecipe.methodId,
  documentProjection: singleVectorDocumentProjection,
  queryRecipe: singleVectorQueryRecipe,
  projectQuery: (text) =>
    Object.freeze([Object.freeze({ inputKey: "full:0000", text, weight: 1 })]),
  prepareScorer: prepareSingleVectorScorer,
});
