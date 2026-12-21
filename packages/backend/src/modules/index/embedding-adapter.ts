import { EMBEDDING_MODEL } from "../embedding/model";
import type { EmbedRequestOptions, EmbeddingService } from "../embedding/service";
import type { EmbeddingBatch, EmbeddingPort } from "@lorelum/engine";

export interface CancellableEmbeddingPort extends EmbeddingPort {
  embed(inputs: readonly string[], options?: EmbedRequestOptions): Promise<EmbeddingBatch>;
}

/** Adapts the daemon's in-process model service to Engine's dependency-only port. */
export function createEmbeddingAdapter(service: EmbeddingService): EmbeddingPort {
  return Object.freeze({
    maxBatchSize: EMBEDDING_MODEL.maxInputs,
    embed: (inputs: readonly string[]) => service.embed("document", inputs),
  });
}

/** Adapts the same daemon-lifetime model to semantic query inputs. */
export function createQueryEmbeddingAdapter(service: EmbeddingService): CancellableEmbeddingPort {
  return Object.freeze({
    maxBatchSize: EMBEDDING_MODEL.maxInputs,
    embed: (inputs: readonly string[], options?: EmbedRequestOptions) =>
      service.embedQuery(inputs, options),
  });
}
