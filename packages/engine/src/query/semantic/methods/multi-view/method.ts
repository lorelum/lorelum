import { multiViewDocumentProjection } from "../../projections/multi-view";
import type { QueryExecutionRecipe, VectorRetrievalMethod } from "../types";
import { projectMultiViewQuery } from "./query-views";
import { prepareMultiViewScorer } from "./scoring";

export const multiViewQueryRecipe: QueryExecutionRecipe = Object.freeze({
  methodId: "multi-view-vector",
  queryVersion: 3,
  scoringVersion: 2,
});

export const multiViewMethod = Object.freeze<VectorRetrievalMethod>({
  methodId: multiViewQueryRecipe.methodId,
  documentProjection: multiViewDocumentProjection,
  queryRecipe: multiViewQueryRecipe,
  projectQuery: projectMultiViewQuery,
  prepareScorer: prepareMultiViewScorer,
});
