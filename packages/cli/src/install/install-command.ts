import type { ConfigReader } from "@lorelum/config";
import {
  InvalidResourcePathError,
  InvalidSourcePathError,
  PackNotInstalledError,
  PackUpdateSourceChangedError,
  PackValidationError,
  PracticeConflictError,
  SnapshotFormatError,
  StoreBusyError,
  StoreRecoveryRequiredError,
  UpgradeRequiredError,
  decodePackDirectory,
  type DecodedPackDirectory,
  type InstallResult,
  type LocalStore,
  type StorageRoot,
} from "@lorelum/engine";
import type { RegistryRelease } from "@lorelum/format";
import type { IndexRuntimeClient } from "@lorelum/backend/coordination";
import { opendir, realpath, stat } from "node:fs/promises";

import type { JsonSchema } from "../output/protocol.js";
import type { OutputWriter } from "../output/protocol.js";
import type { CommandDefinition, CommandOption } from "../registry.js";
import {
  CliError,
  cliErrorCodes,
  frameworkErrorCodes,
  invalidInvocationError,
  toVisibleCliError,
} from "../runtime/errors.js";
import { resolveInvocationStorageRoot } from "../store/storage-root.js";
import {
  loadSemanticRetrievalSettings,
  type SemanticRetrievalSettings,
} from "../query/settings.js";
import {
  mutationResultProperties,
  mutationResultRequired,
  stringSchema,
  toMutationResultData,
} from "../store/mutation-result.js";
import { loadRegistry, type LoadedRegistry } from "./load-registry.js";
import { loadLocalRegistry, type LoadedLocalRegistry } from "./local-registry.js";
import {
  materializeLocalRegistryRelease,
  materializeRegistryRelease,
  type MaterializedPackSource,
} from "./materialize-source.js";
import { parsePackSpecifier } from "./pack-specifier.js";
import { selectRegistry, type RegistrySelection } from "./registry-selection.js";
import { RegistryReleases, withRegistryRelease } from "./registry-release.js";
import {
  failedInstallIndexSync,
  type InstallIndexSync,
  syncSemanticIndexAfterInstall,
} from "./sync-semantic-index.js";

import type { Logger, TraceId } from "@lorelum/log";

export interface InstallCommandServices {
  /** Core storage dependencies are supplied by the CLI composition root. */
  readonly store: Pick<LocalStore, "install" | "upgrade" | "readInstalledPackVersions">;
  readonly storageRoot: StorageRoot;
  /** Install submits derived-index synchronization after its canonical commit. */
  readonly createIndexRuntimeClient: (
    traceId?: TraceId,
    debug?: boolean,
  ) => Promise<IndexRuntimeClient>;
  readonly progressWriter?: OutputWriter;
  readonly loadSemanticSettings?: (readConfig?: ConfigReader) => Promise<SemanticRetrievalSettings>;
  /** Ancillary dependencies default to the production implementations. */
  readonly loadRegistry?: (locator?: string) => Promise<LoadedRegistry>;
  readonly loadLocalRegistry?: (directory: string) => Promise<LoadedLocalRegistry>;
  readonly selectRegistry?: (selector?: string) => Promise<RegistrySelection>;
  readonly materializeRelease?: (
    release: RegistryRelease,
    repository: string,
  ) => Promise<MaterializedPackSource>;
  readonly materializeLocalRelease?: (
    release: RegistryRelease,
    worktree: string,
  ) => Promise<MaterializedPackSource>;
  readonly decodePackDirectory?: (directory: string) => Promise<DecodedPackDirectory>;
  readonly resolveLocalPackDirectory?: (directory: string) => Promise<string>;
}

export type ResolvedInstallCommandServices = Required<InstallCommandServices>;

const indexSyncSchema: JsonSchema = {
  oneOf: [
    {
      type: "object",
      additionalProperties: false,
      required: ["state", "operationId", "phase"],
      properties: {
        state: { const: "pending" },
        operationId: stringSchema,
        phase: { enum: ["preparing", "building"] },
      },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["state", "index"],
      properties: {
        state: { const: "ready" },
        index: {
          type: "object",
          additionalProperties: false,
          required: ["state", "profileId"],
          properties: {
            state: { enum: ["ready"] },
            profileId: stringSchema,
            vectorCount: { type: "integer" },
          },
        },
      },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["state", "error"],
      properties: {
        state: { const: "failed" },
        error: {
          type: "object",
          additionalProperties: false,
          required: ["code", "message"],
          properties: { code: stringSchema, message: stringSchema },
        },
      },
    },
  ],
};

const registryResultSchema: JsonSchema = {
  oneOf: [
    {
      type: "object",
      additionalProperties: false,
      required: ["name", "repository"],
      properties: { name: stringSchema, repository: stringSchema, alias: stringSchema },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["name", "alias"],
      properties: { name: stringSchema, alias: stringSchema },
    },
  ],
};

const registrySourceSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["type", "ref", "commit"],
  properties: {
    type: { enum: ["git", "local-git"] },
    ref: stringSchema,
    commit: stringSchema,
  },
};

const directorySourceSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["type"],
  properties: { type: { const: "directory" } },
};

const packResultSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["name", "version"],
  properties: { name: stringSchema, version: stringSchema },
};

const mutationResultDataProperties = {
  pack: packResultSchema,
  ...mutationResultProperties,
  idempotent: { type: "boolean" },
  artifactDigest: stringSchema,
  packRoot: stringSchema,
} satisfies Readonly<Record<string, JsonSchema>>;

const mutationResultDataRequired = [
  "pack",
  ...mutationResultRequired,
  "idempotent",
  "artifactDigest",
  "packRoot",
];

const registryMutationBranch: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["registry", "source", ...mutationResultDataRequired],
  properties: {
    ...mutationResultDataProperties,
    registry: registryResultSchema,
    source: registrySourceSchema,
  },
};

const directoryMutationBranch: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["source", ...mutationResultDataRequired],
  properties: {
    ...mutationResultDataProperties,
    source: directorySourceSchema,
  },
};

export const singleUpdateResultSchema: JsonSchema = {
  oneOf: [registryMutationBranch, directoryMutationBranch],
};

const installResultSchema: JsonSchema = {
  oneOf: [
    {
      type: "object",
      additionalProperties: false,
      required: ["registry", "source", ...mutationResultDataRequired, "indexSync"],
      properties: {
        ...mutationResultDataProperties,
        registry: registryResultSchema,
        source: registrySourceSchema,
        indexSync: indexSyncSchema,
      },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["source", ...mutationResultDataRequired, "indexSync"],
      properties: {
        ...mutationResultDataProperties,
        source: directorySourceSchema,
        indexSync: indexSyncSchema,
      },
    },
  ],
};

const registryMutationErrorCodes = Object.freeze([
  ...frameworkErrorCodes,
  cliErrorCodes.registryAliasNotFound,
  cliErrorCodes.registryCatalogBusy,
  cliErrorCodes.registryCatalogInvalid,
  cliErrorCodes.registryUnavailable,
  cliErrorCodes.registryInvalid,
  cliErrorCodes.registryPackNotFound,
  cliErrorCodes.registryVersionNotFound,
  cliErrorCodes.sourceUnavailable,
  cliErrorCodes.sourceInvalid,
  cliErrorCodes.packInvalid,
  cliErrorCodes.practiceConflict,
  cliErrorCodes.storeBusy,
  cliErrorCodes.storeRecoveryRequired,
]);

const installErrorCodes = Object.freeze([
  ...registryMutationErrorCodes,
  cliErrorCodes.packUpdateRequired,
]);

export const updateErrorCodes = Object.freeze([
  ...registryMutationErrorCodes,
  cliErrorCodes.packNotInstalled,
]);

export function optionString(
  options: Readonly<Record<string, unknown>>,
  name: string,
): string | undefined {
  const value = options[name];
  return typeof value === "string" ? value : undefined;
}

async function resolveLocalPackDirectory(directory: string): Promise<string> {
  try {
    const resolved = await realpath(directory);
    const info = await stat(resolved);
    if (!info.isDirectory()) throw new Error("not a directory");
    const handle = await opendir(resolved);
    await handle.close();
    return resolved;
  } catch (error) {
    throw new CliError(
      cliErrorCodes.sourceUnavailable,
      "The local Pack directory is unavailable. Confirm the directory and retry.",
      undefined,
      { cause: error },
    );
  }
}

export function visiblePackError(error: unknown, command: string): CliError {
  if (error instanceof PackUpdateSourceChangedError) {
    return new CliError(
      cliErrorCodes.sourceUnavailable,
      "The installed Pack changed update source; check it again.",
      undefined,
      { cause: error },
    );
  }
  if (
    error instanceof SnapshotFormatError ||
    error instanceof PackValidationError ||
    error instanceof InvalidSourcePathError ||
    error instanceof InvalidResourcePathError
  ) {
    return new CliError(cliErrorCodes.packInvalid, "The selected Pack is invalid.", undefined, {
      cause: error,
    });
  }
  if (error instanceof UpgradeRequiredError) {
    return new CliError(
      cliErrorCodes.packUpdateRequired,
      "The selected Pack has changed; use `lore pack update` to replace it.",
      undefined,
      { cause: error },
    );
  }
  if (error instanceof PackNotInstalledError) {
    return new CliError(
      cliErrorCodes.packNotInstalled,
      "The specified Pack is not installed.",
      undefined,
      { cause: error },
    );
  }
  if (error instanceof PracticeConflictError) {
    return new CliError(
      cliErrorCodes.practiceConflict,
      `Practice "${error.practiceId}" conflicts with an installed Pack.`,
      undefined,
      { cause: error },
    );
  }
  if (error instanceof StoreBusyError) {
    return new CliError(cliErrorCodes.storeBusy, "The local Pack store is busy.", undefined, {
      cause: error,
    });
  }
  if (error instanceof StoreRecoveryRequiredError) {
    return new CliError(
      cliErrorCodes.storeRecoveryRequired,
      "The local Pack store requires recovery.",
      undefined,
      { cause: error },
    );
  }
  return toVisibleCliError(
    error,
    command === "pack.install" ? installErrorCodes : updateErrorCodes,
    command,
  );
}

export function packMutationData(decoded: DecodedPackDirectory, result: InstallResult) {
  return {
    pack: { name: decoded.candidate.pack.name, version: decoded.candidate.pack.version },
    ...toMutationResultData(result),
    idempotent: result.idempotent,
    artifactDigest: result.artifactDigest,
    packRoot: result.packRoot,
  };
}

export async function mutateDirectoryPack(
  services: ResolvedInstallCommandServices,
  storageRoot: StorageRoot,
  sourceDirectory: string,
  operation: "install" | "update",
) {
  const directory = await services.resolveLocalPackDirectory(sourceDirectory);
  const decoded = await services.decodePackDirectory(directory);
  const args = [storageRoot, decoded.candidate, decoded.diagnostics] as const;
  const source = { kind: "directory" } as const;
  const result =
    operation === "update"
      ? await services.store.upgrade(...args, { source, mode: "explicit" })
      : await services.store.install(...args, { source });
  return { ...packMutationData(decoded, result), source: { type: "directory" } };
}

async function synchronizeIndex(
  services: ResolvedInstallCommandServices,
  root: StorageRoot,
  readConfig?: ConfigReader,
  traceId?: TraceId,
  debug?: boolean,
  log?: Logger,
): Promise<InstallIndexSync> {
  try {
    const settings = await services.loadSemanticSettings(readConfig);
    return await syncSemanticIndexAfterInstall(
      root,
      await services.createIndexRuntimeClient(traceId, debug),
      settings.retrievalMethod,
    );
  } catch (error) {
    log?.warn("pack.install.index-sync-failed", { storageRoot: root.rootPath }, error);
    return failedInstallIndexSync(error);
  }
}

export function resolveInstallServices(
  services: InstallCommandServices,
): ResolvedInstallCommandServices {
  return {
    loadRegistry: services.loadRegistry ?? loadRegistry,
    loadLocalRegistry: services.loadLocalRegistry ?? loadLocalRegistry,
    selectRegistry: services.selectRegistry ?? selectRegistry,
    materializeRelease: services.materializeRelease ?? materializeRegistryRelease,
    materializeLocalRelease: services.materializeLocalRelease ?? materializeLocalRegistryRelease,
    decodePackDirectory: services.decodePackDirectory ?? decodePackDirectory,
    resolveLocalPackDirectory: services.resolveLocalPackDirectory ?? resolveLocalPackDirectory,
    createIndexRuntimeClient: services.createIndexRuntimeClient,
    loadSemanticSettings:
      services.loadSemanticSettings ??
      ((readConfig?: ConfigReader) => loadSemanticRetrievalSettings({}, readConfig)),
    progressWriter: services.progressWriter ?? process.stderr,
    store: services.store,
    storageRoot: services.storageRoot,
  };
}

export const registryOption: CommandOption = {
  longFlag: "--registry",
  description: "Use a saved Registry alias or a supported remote Git repository.",
  value: { name: "source", required: true },
  optionRequired: false,
};
export const pathOption: CommandOption = {
  longFlag: "--path",
  description: "Use one local Pack directory instead of a Pack name or --registry.",
  value: { name: "directory", required: true },
  optionRequired: false,
};

export function createInstallCommand(services: InstallCommandServices): CommandDefinition {
  const resolved = resolveInstallServices(services);
  return {
    name: "pack.install",
    summary: "Install a Knowledge Pack into the selected local Store.",
    positionals: [{ name: "pack[@version]", required: false }],
    options: [registryOption, pathOption],
    resultSchema: installResultSchema,
    errorCodes: installErrorCodes,
    exitCodes: [0, 2],
    usesStoreRoot: true,
    help: {
      notes: [
        "Provide either <pack[@version]> (optionally with --registry) or --path <directory>, not both.",
      ],
      examples: [
        { id: "root-install", args: ["agentic-coding"] },
        { args: ["--path", "./my-pack"] },
      ],
    },
    async handler(invocation) {
      try {
        const directory = optionString(invocation.options, "path");
        const registry = optionString(invocation.options, "registry");
        const spec = invocation.positionals[0];
        const root = resolveInvocationStorageRoot(
          invocation.options.storeRoot,
          resolved.storageRoot,
        );
        let data: Readonly<Record<string, unknown>>;
        if (directory !== undefined) {
          if (!directory || spec !== undefined || registry !== undefined)
            throw invalidInvocationError();
          data = await mutateDirectoryPack(resolved, root, directory, "install");
        } else {
          if (spec === undefined) throw invalidInvocationError();
          const { packName, requestedVersion } = parsePackSpecifier(spec);
          const releases = new RegistryReleases(resolved);
          const release = await releases.resolve(
            await releases.select(registry),
            packName,
            requestedVersion,
          );
          data = await withRegistryRelease(resolved, release, async (decoded, provenance) => {
            const result = await resolved.store.install(
              root,
              decoded.candidate,
              decoded.diagnostics,
              { source: release.source },
            );
            return { ...packMutationData(decoded, result), ...provenance };
          });
        }
        const indexSync = await synchronizeIndex(
          resolved,
          root,
          invocation.readConfig,
          invocation.traceId,
          invocation.options.debug === true,
          invocation.log,
        );
        if (indexSync.state === "failed") {
          try {
            resolved.progressWriter.write(
              "index: sync failed; run lore index build for this Store\n",
            );
          } catch {
            /* Closed stderr must not change the canonical install result. */
          }
        }
        return { data: { ...data, indexSync } };
      } catch (error) {
        throw visiblePackError(error, "pack.install");
      }
    },
  };
}
