import type { Registry, RegistryPack, RegistryRelease } from "@lorelum/format";

import { CliError, cliErrorCodes } from "../runtime/errors.js";

interface ResolvedRegistryRelease {
  readonly pack: RegistryPack;
  readonly release: RegistryRelease;
}

/** Registry descriptors guarantee non-empty releases and unique SemVer precedence. */
export function latestRegistryRelease(
  releases: readonly RegistryRelease[],
  channel: "all" | "stable",
): RegistryRelease | undefined {
  let latest: RegistryRelease | undefined;
  for (const release of releases) {
    if (channel === "stable" && release.version.split("+", 1)[0]!.includes("-")) continue;
    if (!latest || Bun.semver.order(release.version, latest.version) > 0) latest = release;
  }
  return latest;
}

export function resolveRegistryRelease(
  registry: Registry,
  packName: string,
  requestedVersion?: string,
): ResolvedRegistryRelease {
  const pack = registry.packs.find((candidate) => candidate.name === packName);
  if (pack === undefined) {
    throw new CliError(
      cliErrorCodes.registryPackNotFound,
      `Pack "${packName}" is not present in the selected Registry.`,
    );
  }

  const release =
    requestedVersion === undefined
      ? latestRegistryRelease(pack.releases, "stable")
      : pack.releases.find((candidate) => candidate.version === requestedVersion);
  if (release === undefined) {
    const message =
      requestedVersion === undefined
        ? `Pack "${packName}" has no stable release in the selected Registry.`
        : `Pack "${packName}" has no release for version "${requestedVersion}".`;
    throw new CliError(cliErrorCodes.registryVersionNotFound, message);
  }
  return { pack, release };
}
