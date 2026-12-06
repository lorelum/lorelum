import type { CommandDefinition } from "../registry.js";
import { invalidInvocationError } from "../runtime/errors.js";
import { resolveInvocationStorageRoot } from "../store/storage-root.js";
import {
  optionString,
  registryOption,
  resolveInstallServices,
  updateErrorCodes,
  visiblePackError,
  type InstallCommandServices,
} from "./install-command.js";
import { checkUpdate, directoryGuidance, installedTargets, parseTargets } from "./pack-updates.js";
import { RegistryReleases } from "./registry-release.js";
import { failedItem, packReport, reportSchema, type ReportItem } from "./update-report.js";

export function createOutdatedCommand(services: InstallCommandServices): CommandDefinition {
  const resolved = resolveInstallServices(services);
  return {
    name: "pack.outdated",
    summary:
      "Check installed Packs for higher stable releases without downloading. Use --registry only with named Packs.",
    positionals: [{ name: "pack", required: false, variadic: true }],
    options: [registryOption],
    errorCodes: updateErrorCodes,
    resultSchema: reportSchema("outdated"),
    exitCodes: [0, 1, 2],
    usesStoreRoot: true,
    async handler({ options, positionals, log }) {
      try {
        const selector = optionString(options, "registry");
        if (selector !== undefined && positionals.length === 0)
          throw invalidInvocationError("Name at least one Pack when using --registry.");
        const specs = parseTargets(positionals, true);
        const root = resolveInvocationStorageRoot(options.storeRoot, resolved.storageRoot);
        const targets = await installedTargets(resolved, root, specs);
        const releases = new RegistryReleases(resolved);
        const checks = await Promise.all(
          targets.map((target) => checkUpdate(releases, target, selector, "pack.outdated")),
        );
        const items: ReportItem[] = [];
        for (const [index, target] of targets.entries()) {
          const base = {
            name: target.name,
            ...(target.installed ? { installedVersion: target.installed.version } : {}),
          };
          const check = checks[index]!;
          switch (check.kind) {
            case "failed":
              log?.warn(
                "pack.outdated.item-failed",
                {
                  pack: target.name,
                  code: check.error.code,
                  ...(check.source === undefined ? {} : { source: check.source }),
                },
                check.error,
              );
              items.push(
                failedItem(
                  { ...base, ...(check.source === undefined ? {} : { source: check.source }) },
                  check.error,
                ),
              );
              break;
            case "directory":
              items.push({
                ...base,
                status: "manual",
                source: "directory",
                message: directoryGuidance,
              });
              break;
            case "release":
              items.push({
                ...base,
                status: check.higher ? "available" : "current",
                latestVersion: check.selected.release.version,
                source: check.selected.label,
              });
              break;
          }
        }
        return packReport(items);
      } catch (error) {
        throw visiblePackError(error, "pack.outdated");
      }
    },
  };
}
