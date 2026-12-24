import type { ConfigReader } from "@lorelum/config";
import type { ListService, StorageRoot } from "@lorelum/engine";
import type { ReadHint } from "@lorelum/backend/client";
import type { Logger } from "@lorelum/log";
import {
  loadAgentHookSettings,
  loadSubagentPackCatalogSetting,
  type AgentHookSettings,
} from "./agent-settings.js";
import { createCatalogReader } from "./services/catalog.js";
import { createShellAssociator } from "./services/shell-association.js";
import { createReadHintReader } from "./services/read-hints.js";
import type { AgyCompactTracker } from "./hosts/agy-compact-cursor.js";
import type { AutoUpdatePoller, HookEndpoint, HookHost } from "./types.js";

export { parseHookInvocation, type HookInvocation } from "./parse-invocation.js";

/** Injection belongs to the composition boundary, not to individual host protocols. */
export interface HookServiceOverrides {
  readonly list: Pick<ListService, "listPackDetails">;
  readonly storageRoot: StorageRoot;
  readonly practiceHints?: {
    readRecentHints(hostKey: string, sessionId: string): Promise<readonly ReadHint[]>;
  };
  readonly agentHookSettings?: () => Promise<AgentHookSettings>;
  readonly subagentPackCatalog?: () => Promise<boolean>;
  readonly autoUpdate?: AutoUpdatePoller;
  readonly agyCompactTracker?: AgyCompactTracker;
  readonly platform?: NodeJS.Platform;
  readonly readConfig?: ConfigReader;
}

/** Production defaults are assembled lazily; only the selected host and operation load modules or perform IO. */
export async function createHookEndpoint(
  host: HookHost,
  overrides: Partial<HookServiceOverrides> = {},
  storeRoot?: string,
  log?: Logger,
  defaultReadConfig?: ConfigReader,
): Promise<HookEndpoint> {
  let enginePromise: Promise<typeof import("@lorelum/engine")> | undefined;
  const loadEngine = () => (enginePromise ??= import("@lorelum/engine"));
  const readConfig = overrides.readConfig ?? defaultReadConfig;

  let hintsPromise:
    | Promise<{ readRecentHints(hostKey: string, sessionId: string): Promise<readonly ReadHint[]> }>
    | undefined;
  const lazyHints = {
    async readRecentHints(hostKey: string, sessionId: string): Promise<readonly ReadHint[]> {
      if (overrides.practiceHints !== undefined) {
        return overrides.practiceHints.readRecentHints(hostKey, sessionId);
      }
      hintsPromise ??= import("../practice-hints/backend.js").then(
        ({ createOptionalPracticeHints }) =>
          createOptionalPracticeHints(
            undefined,
            // Extension bridges degrade visibly when the candidate service fails.
            host === "omp" || host === "dsh"
              ? {
                  onReadHintsError(error) {
                    throw error;
                  },
                }
              : {},
          ),
      );
      return (await hintsPromise).readRecentHints(hostKey, sessionId);
    },
  };

  let autoUpdatePromise: Promise<AutoUpdatePoller> | undefined;
  const autoUpdate: AutoUpdatePoller = overrides.autoUpdate ?? {
    async poll(deliver) {
      autoUpdatePromise ??= import("../update/auto-check.js").then(({ createAutoUpdateService }) =>
        createAutoUpdateService(readConfig === undefined ? {} : { readConfig }),
      );
      return (await autoUpdatePromise).poll(deliver);
    },
  };

  const services = {
    ...createCatalogReader(
      {
        async getList() {
          return overrides.list ?? (await loadEngine()).createListService();
        },
        async getStorageRoot() {
          return overrides.storageRoot ?? (await loadEngine()).defaultStorageRoot();
        },
      },
      storeRoot,
    ),
    ...createShellAssociator(
      overrides.agentHookSettings ??
        (() => loadAgentHookSettings({}, host === "omp" ? host : undefined, readConfig)),
      host === "omp"
        ? (settings, syntax) => (settings.shell === "bash" ? "posix" : (settings.shell ?? syntax))
        : undefined,
    ),
    ...createReadHintReader(lazyHints),
    autoUpdate,
    isSubagentCatalogEnabled:
      overrides.subagentPackCatalog ?? (() => loadSubagentPackCatalogSetting({}, readConfig)),
  };

  const platform = overrides.platform ?? process.platform;
  switch (host) {
    case "agy": {
      const [{ createAgyEndpoint }, trackerModule] = await Promise.all([
        import("./hosts/agy.js"),
        overrides.agyCompactTracker === undefined
          ? import("./hosts/agy-compact-cursor.js")
          : Promise.resolve(undefined),
      ]);
      const compactTracker =
        overrides.agyCompactTracker ?? trackerModule!.createAgyCompactTracker();
      return createAgyEndpoint({ ...services, compactTracker }, platform, log);
    }
    case "codex":
    case "claude":
    case "cursor":
    case "workbuddy":
    case "zcode":
      return (await import("./hosts/native.js")).createNativeEndpoint(
        host,
        services,
        platform,
        log,
      );
    case "omp":
      return (await import("./hosts/omp.js")).createOmpEndpoint(services, platform, log);
    case "dsh":
      return (await import("./hosts/dsh.js")).createDshEndpoint(services, log);
  }
}
