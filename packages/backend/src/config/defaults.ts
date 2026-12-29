import { DEFAULT_BACKEND_SETTINGS } from "./model";
import { DEFAULT_EMBEDDING_CONFIG } from "./embedding";
import { DEFAULT_RERANKER_CONFIG } from "./reranker";

/** Defaults for the sections this consumer owns; application bootstrap decides when to persist. */
export function defaultBackendConfigSections() {
  return {
    backend: DEFAULT_BACKEND_SETTINGS,
    embedding: {
      threads: DEFAULT_EMBEDDING_CONFIG.threads,
      download: { ...DEFAULT_EMBEDDING_CONFIG.download },
    },
    reranker: {
      enabled: DEFAULT_RERANKER_CONFIG.enabled,
      threads: DEFAULT_RERANKER_CONFIG.threads,
      timeoutMs: DEFAULT_RERANKER_CONFIG.timeoutMs,
      download: { ...DEFAULT_RERANKER_CONFIG.download },
    },
  };
}
