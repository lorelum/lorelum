import type { DecodedPackDirectory, PackUpdateSource } from "@lorelum/engine";
import type { Registry, RegistryRelease } from "@lorelum/format";
import { CliError, cliErrorCodes } from "../runtime/errors.js";
import type { ResolvedInstallCommandServices } from "./install-command.js";
import { resolveRegistryRepository } from "./load-registry.js";
import type { RegistrySelection } from "./registry-selection.js";
import { resolveRegistryRelease } from "./resolve-release.js";

interface Descriptor {
  registry: Registry;
  repository: string;
  slug?: string;
}

export interface SelectedRegistry {
  selection: RegistrySelection;
  source: Exclude<PackUpdateSource, { kind: "directory" }>;
  label: string;
  descriptorKey: string;
}

export interface SelectedRelease extends SelectedRegistry {
  packName: string;
  release: RegistryRelease;
  descriptor: Descriptor;
}

/** A command's descriptor snapshot. Neither candidates nor failed lookups survive the invocation. */
export class RegistryReleases {
  private readonly descriptors = new Map<string, Promise<Descriptor>>();
  private readonly selections = new Map<string | undefined, Promise<RegistrySelection>>();

  constructor(private readonly services: ResolvedInstallCommandServices) {}

  async select(selector?: string, saved?: PackUpdateSource): Promise<SelectedRegistry> {
    const stored = selector === undefined ? saved : undefined;
    const entry =
      selector ??
      (stored?.kind === "remote"
        ? stored.locator
        : stored?.kind === "local-registry"
          ? stored.alias
          : undefined);
    let pending = this.selections.get(entry);
    if (pending === undefined) {
      pending = this.services.selectRegistry(entry);
      this.selections.set(entry, pending);
    }
    const selection = await pending;
    if (stored?.kind === "local-registry" && selection.kind !== "local") {
      throw new CliError(
        cliErrorCodes.sourceUnavailable,
        "The saved local Registry alias no longer selects a local Git Registry. Restore it or specify --registry.",
      );
    }
    let source: SelectedRegistry["source"];
    let descriptorKey: string;
    if (selection.kind === "local") {
      source = { kind: "local-registry", alias: selection.alias };
      descriptorKey = `local:${selection.worktree}`;
    } else if (selection.locator === undefined) {
      source = { kind: "remote", locator: "official" };
      descriptorKey = resolveRegistryRepository().gitUrl;
    } else {
      const locator = resolveRegistryRepository(selection.locator).gitUrl;
      descriptorKey = locator;
      source = { kind: "remote", locator };
    }
    const name = selection.alias ?? (source.kind === "remote" ? source.locator : source.alias);
    return {
      selection,
      source,
      descriptorKey,
      label: entry === undefined ? `${name} (default)` : name,
    };
  }

  async resolve(
    selected: SelectedRegistry,
    packName: string,
    version?: string,
  ): Promise<SelectedRelease> {
    const { selection, descriptorKey } = selected;
    let pending = this.descriptors.get(descriptorKey);
    if (pending === undefined) {
      pending = this.load(selection);
      this.descriptors.set(descriptorKey, pending);
    }
    const descriptor = await pending;
    const { release } = resolveRegistryRelease(descriptor.registry, packName, version);
    return { ...selected, descriptor, release, packName };
  }

  private async load(selection: RegistrySelection): Promise<Descriptor> {
    if (selection.kind === "remote") {
      const { registry, repository } = await this.services.loadRegistry(selection.locator);
      return { registry, repository: repository.gitUrl, slug: repository.slug };
    }
    try {
      const { registry, repository } = await this.services.loadLocalRegistry(selection.worktree);
      return { registry, repository: repository.worktree };
    } catch (error) {
      if (error instanceof CliError && error.code === cliErrorCodes.registryUnavailable) {
        throw new CliError(
          cliErrorCodes.sourceUnavailable,
          "The Pack source is unavailable.",
          undefined,
          {
            cause: error,
          },
        );
      }
      throw error;
    }
  }
}

interface RegistryProvenance {
  registry: { name: string; alias?: string; repository?: string };
  source: { type: "local-git" | "git"; ref: string; commit: string };
}

export async function withRegistryRelease<T>(
  services: ResolvedInstallCommandServices,
  { selection, descriptor, release, packName }: SelectedRelease,
  commit: (decoded: DecodedPackDirectory, provenance: RegistryProvenance) => Promise<T>,
): Promise<T> {
  const local = selection.kind === "local";
  const materialized = await (
    local ? services.materializeLocalRelease : services.materializeRelease
  )(release, descriptor.repository);
  try {
    const decoded = await services.decodePackDirectory(materialized.directory);
    if (
      decoded.candidate.pack.name !== packName ||
      decoded.candidate.pack.version !== release.version
    ) {
      throw new CliError(
        cliErrorCodes.packInvalid,
        "The fetched Pack identity does not match the Registry release.",
      );
    }
    return await commit(decoded, {
      registry: {
        name: descriptor.registry.name,
        ...(descriptor.slug === undefined ? {} : { repository: descriptor.slug }),
        ...(selection.alias === undefined || selection.alias === "official"
          ? {}
          : { alias: selection.alias }),
      },
      source: {
        type: local ? "local-git" : "git",
        ref: materialized.resolvedRef,
        commit: materialized.resolvedCommit,
      },
    });
  } finally {
    await materialized.cleanup().catch(() => undefined);
  }
}
