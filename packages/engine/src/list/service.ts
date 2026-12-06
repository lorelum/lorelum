import {
  createLocalStore,
  defaultStorageRoot,
  type LocalStore,
  type StorageRoot,
} from "../local-store/index.js";
import { UnknownPackError } from "./errors.js";
import { retrievePackDetails, retrievePackPractices, retrievePacks } from "./retrieve.js";
import type {
  ListPackDetailsResult,
  ListPackPracticesResult,
  ListPackRequest,
  ListPacksResult,
  ListRequest,
} from "./types.js";

export interface ListService {
  list(request?: ListRequest): Promise<ListPacksResult>;
  listPackDetails(request?: ListRequest): Promise<ListPackDetailsResult>;
  listPack(request: ListPackRequest): Promise<ListPackPracticesResult>;
}

type ListStore = Pick<LocalStore, "open" | "readInstalledPackDetails"> &
  Partial<Pick<LocalStore, "readInstalledPackCatalog" | "readInstalledPackPractices">>;

export interface ListServiceOptions {
  readonly store?: ListStore;
  readonly storageRoot?: StorageRoot;
}

/** Application boundary for the LocalStore-backed Pack catalog. */
export function createListService(options: ListServiceOptions = {}): ListService {
  const store = options.store ?? createLocalStore();
  const fallbackStorageRoot = options.storageRoot ?? defaultStorageRoot();

  return {
    async list(request: ListRequest = {}): Promise<ListPacksResult> {
      const root = request.storageRoot ?? fallbackStorageRoot;
      if (store.readInstalledPackCatalog !== undefined) {
        return store.readInstalledPackCatalog(root);
      }
      const opened = await store.open(root);
      return {
        ...retrievePacks({
          packs: opened.packs,
          effectivePractices: opened.effectivePractices,
        }),
        generation: opened.generation,
        effectiveRevision: opened.effectiveRevision,
      };
    },

    async listPackDetails(request: ListRequest = {}): Promise<ListPackDetailsResult> {
      const opened = await store.readInstalledPackDetails(
        request.storageRoot ?? fallbackStorageRoot,
      );
      return {
        ...retrievePackDetails({ packs: opened.packs }),
        generation: opened.generation,
        effectiveRevision: opened.effectiveRevision,
      };
    },

    async listPack(request: ListPackRequest): Promise<ListPackPracticesResult> {
      if (typeof request.packName !== "string" || request.packName.trim().length === 0) {
        throw new UnknownPackError(String(request.packName));
      }
      const root = request.storageRoot ?? fallbackStorageRoot;
      if (store.readInstalledPackPractices !== undefined) {
        const result = await store.readInstalledPackPractices(root, request.packName);
        if (result === undefined) throw new UnknownPackError(request.packName);
        return {
          pack: result.pack,
          practices: result.practices.map((row) => ({
            id: row.practiceId,
            title: row.title,
            applies_when: row.appliesWhen,
          })),
          generation: result.generation,
          effectiveRevision: result.effectiveRevision,
        };
      }
      const opened = await store.open(root);
      const retrieved = retrievePackPractices({
        packName: request.packName,
        packs: opened.packs,
        effectivePractices: opened.effectivePractices,
      });
      if (retrieved === null) throw new UnknownPackError(request.packName);
      return {
        ...retrieved,
        generation: opened.generation,
        effectiveRevision: opened.effectiveRevision,
      };
    },
  };
}
