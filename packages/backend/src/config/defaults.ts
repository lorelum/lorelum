import { DEFAULT_BACKEND_SETTINGS } from "./model";
import { DEFAULT_EMBEDDING_CONFIG } from "./embedding";

/** Defaults for the sections this consumer owns; application bootstrap decides when to persist. */
export function defaultBackendConfigSections() {
  return {
    backend: DEFAULT_BACKEND_SETTINGS,
    embedding: {
      threads: DEFAULT_EMBEDDING_CONFIG.threads,
      download: { ...DEFAULT_EMBEDDING_CONFIG.download },
    },
  };
}
