export {
  createBackendClient,
  type BackendClient,
  type BackendQueryRequest,
  type BackendRequestOptions,
  type BackendIndexRequestOptions,
  type CreateBackendClientOptions,
} from "./client";
export type { QueryRanking } from "../modules/query/model";
export type { ModelPreparation } from "../modules/embedding/dto";
export {
  hostKeySchema,
  sessionRefSchema,
  type HostKey,
  type SessionRef,
} from "../modules/sessions/model";
export {
  createSessionService,
  ensureSessionDirectory,
  existingSessionDirectory,
} from "../modules/sessions/service";
export * from "../modules/practice-hints/model";
export {
  MAX_PINNED_HINTS,
  HintWorkingSetError,
  loadHintWorkingSet,
  clearHintWorkingSet,
  dropHintFromWorkingSet,
  pinHintInWorkingSet,
  unpinHintInWorkingSet,
  type HintWorkingSetErrorCode,
  type HintWorkingSetState,
  type HintWorkingSetView,
  type WorkingSetHintItem,
} from "../modules/practice-hints/working-set";
