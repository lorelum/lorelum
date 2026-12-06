import type { InstalledPackVersion, StorageRoot } from "@lorelum/engine";
import { PACK_NAME_REGEX } from "@lorelum/format/primitives";
import { CliError, cliErrorCodes, invalidInvocationError } from "../runtime/errors.js";
import { visiblePackError, type ResolvedInstallCommandServices } from "./install-command.js";
import { parsePackSpecifier, type PackSpecifier } from "./pack-specifier.js";
import { RegistryReleases, type SelectedRelease } from "./registry-release.js";

export const directoryGuidance = "Directory snapshot; use lore pack update --path <directory>.";

/** Validate every argument and resolve duplicates before opening the Store or acquiring a release. */
export function parseTargets(args: readonly string[], namesOnly = false): PackSpecifier[] {
  const distinct = new Map<string, PackSpecifier>();
  for (const arg of args) {
    if (namesOnly && !PACK_NAME_REGEX.test(arg))
      throw invalidInvocationError("Specify installed Pack names without versions.");
    const spec = namesOnly
      ? { packName: arg, requestedVersion: undefined }
      : parsePackSpecifier(arg);
    const previous = distinct.get(spec.packName);
    if (previous !== undefined && previous.requestedVersion !== spec.requestedVersion) {
      throw invalidInvocationError(
        `Conflicting version targets for Pack "${spec.packName}". Specify it only once.`,
      );
    }
    distinct.set(spec.packName, spec);
  }
  return [...distinct.values()];
}

export interface UpdateTarget {
  name: string;
  installed: InstalledPackVersion | undefined;
  requestedVersion: string | undefined;
}

export async function installedTargets(
  services: ResolvedInstallCommandServices,
  root: StorageRoot,
  specs: readonly PackSpecifier[],
): Promise<UpdateTarget[]> {
  const versions = await services.store.readInstalledPackVersions(root);
  if (specs.length === 0) {
    // The committed manifest already orders its entries by Pack name.
    return versions.map((installed) => ({
      name: installed.name,
      installed,
      requestedVersion: undefined,
    }));
  }
  const byName = new Map(versions.map((entry) => [entry.name, entry]));
  return specs.map(({ packName, requestedVersion }) => ({
    name: packName,
    installed: byName.get(packName),
    requestedVersion,
  }));
}

export type CheckedUpdate =
  | { kind: "release"; installed: InstalledPackVersion; selected: SelectedRelease; higher: boolean }
  | { kind: "directory"; installed: InstalledPackVersion }
  | { kind: "failed"; error: CliError; source?: string };

export async function checkUpdate(
  releases: RegistryReleases,
  target: UpdateTarget,
  selector: string | undefined,
  command: string,
): Promise<CheckedUpdate> {
  const { installed } = target;
  if (installed === undefined) {
    return {
      kind: "failed",
      error: new CliError(cliErrorCodes.packNotInstalled, "The specified Pack is not installed."),
    };
  }
  const saved = installed.updateSource;
  if (selector === undefined && saved === null) {
    return {
      kind: "failed",
      error: new CliError(
        cliErrorCodes.sourceUnavailable,
        `Cannot use the saved update source for "${target.name}". Run lore pack update ${target.name} --registry <source> or lore pack update --path <directory>.`,
      ),
    };
  }
  if (selector === undefined && saved?.kind === "directory")
    return { kind: "directory", installed };
  // Only label explicit selectors after validation; an invalid input could contain credentials.
  let source =
    selector !== undefined
      ? undefined
      : saved?.kind === "remote"
        ? saved.locator
        : saved?.kind === "local-registry"
          ? saved.alias
          : undefined;
  try {
    const selection = await releases.select(selector, saved ?? undefined);
    source = selection.label;
    const selected = await releases.resolve(selection, installed.name, target.requestedVersion);
    return {
      kind: "release",
      installed,
      selected,
      higher: Bun.semver.order(selected.release.version, installed.version) > 0,
    };
  } catch (error) {
    return {
      kind: "failed",
      error: visiblePackError(error, command),
      ...(source === undefined ? {} : { source }),
    };
  }
}
