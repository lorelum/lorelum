import type { StorageRoot } from "@lorelum/engine";
import { createInterface } from "node:readline";
import type { Logger } from "@lorelum/log";
import type { CommandDefinition } from "../registry.js";
import { CliError, cliErrorCodes, invalidInvocationError } from "../runtime/errors.js";
import { resolveInvocationStorageRoot } from "../store/storage-root.js";
import {
  mutateDirectoryPack,
  optionString,
  packMutationData,
  pathOption,
  registryOption,
  resolveInstallServices,
  singleUpdateResultSchema,
  updateErrorCodes,
  visiblePackError,
  type InstallCommandServices,
  type ResolvedInstallCommandServices,
} from "./install-command.js";
import {
  checkUpdate,
  directoryGuidance,
  installedTargets,
  parseTargets,
  type CheckedUpdate,
  type UpdateTarget,
} from "./pack-updates.js";
import { RegistryReleases, withRegistryRelease } from "./registry-release.js";
import { failedItem, packReport, reportSchema, type ReportItem } from "./update-report.js";

type CheckedRelease = Extract<CheckedUpdate, { kind: "release" }>;

async function selectInteractive(checked: readonly CheckedUpdate[]): Promise<Set<string>> {
  const available = checked.filter(
    (check): check is CheckedRelease => check.kind === "release" && check.higher,
  );
  const selected = new Set<string>();
  if (available.length === 0) return selected;
  for (const [index, { installed, selected: release }] of available.entries()) {
    process.stdout.write(
      `${index + 1}. ${installed.name}  ${installed.version} -> ${release.release.version}  [${release.label}]\n`,
    );
  }
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const lines = reader[Symbol.asyncIterator]();
    process.stdout.write("Select numbers (e.g. 1,3), all, or Enter to cancel: ");
    const answer = await lines.next();
    const text = answer.done ? "" : answer.value.trim();
    if (text === "all") return new Set(available.map(({ installed }) => installed.name));
    if (!text) return selected;
    for (const part of text.split(",")) {
      const index = part.trim();
      const entry = /^[1-9][0-9]*$/.test(index) ? available[Number(index) - 1] : undefined;
      if (!entry)
        throw invalidInvocationError(
          "Select the displayed numbers, all, or an empty line to cancel.",
        );
      selected.add(entry.installed.name);
    }
    return selected;
  } finally {
    reader.close();
  }
}

async function updateBatch(
  services: ResolvedInstallCommandServices,
  root: StorageRoot,
  targets: UpdateTarget[],
  selector: string | undefined,
  named: boolean,
  interactive: boolean,
  log?: Logger,
) {
  const releases = new RegistryReleases(services);
  const previews: CheckedUpdate[] = [];
  if (interactive) {
    for (const target of targets) {
      // eslint-disable-next-line no-await-in-loop -- reuse each preview at commit time, without parallel Git processes.
      previews.push(await checkUpdate(releases, target, selector, "pack.update"));
    }
  }
  const selection = interactive ? await selectInteractive(previews) : undefined;
  const items: ReportItem[] = [];
  let stopped = false;
  /* eslint-disable no-await-in-loop -- commits are independent and ordered; a Store-wide failure stops subsequent writes. */
  for (const [index, target] of targets.entries()) {
    const base = {
      name: target.name,
      ...(target.installed ? { previousVersion: target.installed.version } : {}),
    };
    if (stopped && !interactive) {
      items.push({
        ...base,
        status: "not-attempted",
        message: "The selected Store cannot accept further updates.",
      });
      continue;
    }
    const check = previews[index] ?? (await checkUpdate(releases, target, selector, "pack.update"));
    if (check.kind === "failed") {
      log?.warn(
        "pack.update.item-failed",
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
      continue;
    }
    if (check.kind === "directory") {
      items.push(
        named
          ? failedItem(
              { ...base, source: "directory" },
              new CliError(cliErrorCodes.sourceUnavailable, directoryGuidance),
            )
          : { ...base, source: "directory", status: "skipped", message: directoryGuidance },
      );
      continue;
    }
    const { selected, installed } = check;
    const summary = { ...base, source: selected.label };
    const higherOnly = target.requestedVersion === undefined;
    if (higherOnly && !check.higher) {
      items.push({ ...summary, status: "unchanged", version: installed.version });
      continue;
    }
    if (selection && !selection.has(target.name)) {
      items.push({ ...summary, status: "skipped", message: "Not selected." });
      continue;
    }
    if (stopped) {
      items.push({
        ...summary,
        status: "not-attempted",
        message: "The selected Store cannot accept further updates.",
      });
      continue;
    }
    try {
      const item = await withRegistryRelease(
        services,
        selected,
        async (decoded): Promise<ReportItem> => {
          const args = [root, decoded.candidate, decoded.diagnostics] as const;
          const intent = {
            source: selected.source,
            ...(selector === undefined ? { selectedFrom: installed.updateSource ?? null } : {}),
          };
          const result = higherOnly
            ? await services.store.upgrade(...args, { ...intent, mode: "higher-only" })
            : await services.store.upgrade(...args, intent);
          if ("status" in result)
            return { ...summary, status: "unchanged", version: result.version };
          return {
            ...summary,
            status: result.idempotent ? "unchanged" : "updated",
            version: selected.release.version,
          };
        },
      );
      items.push(item);
    } catch (error) {
      const visible = visiblePackError(error, "pack.update");
      log?.warn(
        "pack.update.item-failed",
        { pack: target.name, code: visible.code, source: selected.label },
        visible,
      );
      items.push(failedItem(summary, visible));
      stopped =
        visible.code === cliErrorCodes.storeBusy ||
        visible.code === cliErrorCodes.storeRecoveryRequired;
    }
  }
  /* eslint-enable no-await-in-loop */
  return packReport(items);
}

export function createUpdateCommand(services: InstallCommandServices): CommandDefinition {
  const resolved = resolveInstallServices(services);
  return {
    name: "pack.update",
    summary:
      "Update one named Pack, several targets, or all installed Packs. Only named targets accept --registry. Batch updates without exact versions only upgrade.",
    positionals: [{ name: "pack[@version]", required: false, variadic: true }],
    options: [
      registryOption,
      pathOption,
      {
        longFlag: "--interactive",
        shortFlag: "-i",
        optionRequired: false,
        description:
          "Select updates in a terminal; cannot combine with names, --path, --registry, or --json.",
      },
    ],
    resultSchema: { oneOf: [singleUpdateResultSchema, reportSchema("update")] },
    errorCodes: updateErrorCodes,
    exitCodes: [0, 1, 2],
    usesStoreRoot: true,
    help: {
      notes: [
        "Only named targets accept --registry; --path and -i cannot combine with names or --registry.",
      ],
      examples: [{ args: [] }, { args: ["agentic-coding"] }, { args: ["-i"] }],
    },
    async handler({ options, positionals, log }) {
      try {
        const selector = optionString(options, "registry");
        const path = optionString(options, "path");
        const interactive = options.interactive === true;
        const named = positionals.length > 0;
        if (
          interactive &&
          (named ||
            selector !== undefined ||
            path !== undefined ||
            options.json ||
            !process.stdin.isTTY ||
            !process.stdout.isTTY)
        ) {
          throw invalidInvocationError(
            "Use -i in a terminal without names, --path, --registry, or --json.",
          );
        }
        if (path !== undefined && (!path || named || selector !== undefined))
          throw invalidInvocationError("Use --path <directory> without Pack names or --registry.");
        if (selector !== undefined && !named)
          throw invalidInvocationError("Name at least one Pack when using --registry.");
        const specs = parseTargets(positionals);
        const root = resolveInvocationStorageRoot(options.storeRoot, resolved.storageRoot);
        if (path !== undefined)
          return { data: await mutateDirectoryPack(resolved, root, path, "update") };
        const targets = await installedTargets(resolved, root, specs);
        if (positionals.length !== 1)
          return await updateBatch(resolved, root, targets, selector, named, interactive, log);
        const check = await checkUpdate(
          new RegistryReleases(resolved),
          targets[0]!,
          selector,
          "pack.update",
        );
        if (check.kind === "directory")
          throw new CliError(cliErrorCodes.sourceUnavailable, directoryGuidance);
        if (check.kind === "failed") {
          if (check.source === undefined) throw check.error;
          throw new CliError(
            check.error.code,
            `${check.error.message} Registry: ${check.source}.`,
            undefined,
            { cause: check.error },
          );
        }
        const { selected, installed } = check;
        const data = await withRegistryRelease(resolved, selected, async (decoded, provenance) => {
          const result = await resolved.store.upgrade(
            root,
            decoded.candidate,
            decoded.diagnostics,
            {
              source: selected.source,
              ...(selector !== undefined
                ? { mode: "explicit" as const }
                : { selectedFrom: installed.updateSource ?? null }),
            },
          );
          return { ...packMutationData(decoded, result), ...provenance };
        });
        return { data };
      } catch (error) {
        throw visiblePackError(error, "pack.update");
      }
    },
  };
}
