import {
  StoreBusyError,
  StoreRecoveryRequiredError,
  type LocalStore,
  type StorageRoot,
} from "@lorelum/engine";
import type { CommandDefinition } from "../registry.js";
import { CliError, cliErrorCodes, frameworkErrorCodes } from "../runtime/errors.js";
import { resolveInvocationStorageRoot } from "../store/storage-root.js";

/** Transition-alpha only: the first beta must not register a v1 layout converter. */
export function createPackMigrateCommand(services: {
  readonly store: Pick<LocalStore, "migratePackLayout">;
  readonly storageRoot: StorageRoot;
}): CommandDefinition {
  return {
    name: "pack.migrate",
    summary: "Move this alpha Store to Pack-name directories. Refresh saved Pack roots afterward.",
    positionals: [],
    options: [],
    resultSchema: {
      type: "object",
      required: ["layoutVersion", "migrated"],
      additionalProperties: false,
      properties: { layoutVersion: { const: 2 }, migrated: { type: "integer" } },
    },
    errorCodes: [
      ...frameworkErrorCodes,
      cliErrorCodes.storeBusy,
      cliErrorCodes.storeRecoveryRequired,
    ],
    exitCodes: [0, 2],
    async handler({ options }) {
      const root = resolveInvocationStorageRoot(options.storeRoot, services.storageRoot);
      try {
        const { layoutVersion, migrated } = await services.store.migratePackLayout(root);
        return { data: { layoutVersion, migrated } };
      } catch (error) {
        if (error instanceof StoreBusyError) {
          throw new CliError(
            cliErrorCodes.storeBusy,
            "The Pack Store is busy. Retry pack migrate after its current writer finishes.",
          );
        }
        if (error instanceof StoreRecoveryRequiredError) {
          throw new CliError(cliErrorCodes.storeRecoveryRequired, error.message);
        }
        throw error;
      }
    },
  };
}
