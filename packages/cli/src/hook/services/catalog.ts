import type { SessionRef } from "../../runtime/session-ref.js";
import type { ListService, StorageRoot } from "@lorelum/engine";
import { resolveInvocationStorageRoot } from "../../store/storage-root.js";
import { renderInstalledPackCatalog } from "../pack-catalog.js";
import type { AutoUpdatePoller, CatalogReader, ReadHintReader } from "../types.js";

/** Read installed Pack metadata without querying Practices or connecting to the Backend. */
export function createCatalogReader(
  dependencies: {
    readonly getList: () => Promise<Pick<ListService, "listPackDetails">>;
    readonly getStorageRoot: () => Promise<StorageRoot>;
  },
  storeRoot?: string,
): CatalogReader {
  return {
    async readCatalog(options) {
      const [list, defaultRoot] = await Promise.all([
        dependencies.getList(),
        dependencies.getStorageRoot(),
      ]);
      const storageRoot = resolveInvocationStorageRoot(storeRoot, defaultRoot);
      const details = await list.listPackDetails({ storageRoot });
      return renderInstalledPackCatalog(details, options);
    },
  };
}

/** Compact recovery keeps Catalog and read-hints budgets independent; optional hints cannot discard a usable Catalog. */
export async function readCatalogWithReadHints(
  services: CatalogReader & ReadHintReader,
  session: SessionRef,
): Promise<string> {
  const [catalog, hints] = await Promise.all([
    services.readCatalog(),
    services.readHintContext(session).catch(() => undefined),
  ]);
  return hints === undefined ? catalog : `${catalog}\n\n${hints}`;
}

/** Keep update discovery optional to the successful Catalog path and fail-open. */
export async function readCatalogWithUpdateNotice(
  services: CatalogReader & { readonly autoUpdate: AutoUpdatePoller },
  eligible: boolean,
): Promise<string> {
  const context = await services.readCatalog();
  if (!eligible) return context;
  const notice = await services.autoUpdate.poll(true).catch(() => undefined);
  return notice ? `${context}\n\n${notice}` : context;
}
