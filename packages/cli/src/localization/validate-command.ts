import { lstat } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";

import { ConfigError, loadValidateSettings, type ConfigReader } from "@lorelum/config";
import {
  decodePackDirectory,
  defaultPackDirectoryLimits,
  InvalidProjectRootError,
  InvalidResourcePathError,
  InvalidSourcePathError,
  PackValidationError,
  resolveProjectContext,
  SnapshotFormatError,
} from "@lorelum/engine";
import {
  analyzeLocalizationState,
  isBroadTriggerPath,
  type ValidationIssue,
} from "@lorelum/format";
import type { CommandDefinition, CommandResult } from "../registry.js";
import type { JsonSchema, JsonValue } from "../output/protocol.js";
import { frameworkErrorCodes, cliErrorCodes, CliError } from "../runtime/errors.js";
import { discoverPackFiles } from "./filesystem.js";
import {
  assertCanonicalLocaleDirectories,
  assertLocalizedMarkdown,
  canonicalDigests,
  loadManifest,
  localizedForLocale,
  visibleLocalizationError,
} from "./common.js";

const stringSchema: JsonSchema = { type: "string" };
const diagnosticSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["level", "code", "path", "message"],
  properties: {
    level: { enum: ["error", "warning", "info"] },
    code: stringSchema,
    path: stringSchema,
    message: stringSchema,
  },
};
const packResultSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["valid", "diagnostics"],
  properties: {
    valid: { type: "boolean" },
    diagnostics: { type: "array", items: diagnosticSchema },
  },
};
const localeStateSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["locale", "total", "localized", "current", "stale", "missing", "orphaned"],
  properties: {
    locale: stringSchema,
    total: { type: "integer" },
    localized: { type: "integer" },
    current: { type: "array", items: stringSchema },
    stale: { type: "array", items: stringSchema },
    missing: { type: "array", items: stringSchema },
    orphaned: { type: "array", items: stringSchema },
  },
};
const validateResultSchema: JsonSchema = {
  oneOf: [
    {
      type: "object",
      additionalProperties: false,
      required: ["pack", "localization"],
      properties: {
        pack: packResultSchema,
        localization: {
          type: "object",
          additionalProperties: false,
          required: ["locales"],
          properties: { locales: { type: "array", items: localeStateSchema } },
        },
      },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["project"],
      properties: {
        project: {
          type: "object",
          additionalProperties: false,
          required: ["valid", "state", "diagnostics"],
          properties: {
            valid: { type: "boolean" },
            state: { enum: ["ready", "degraded"] },
            diagnostics: { type: "array", items: diagnosticSchema },
          },
        },
      },
    },
  ],
};
const validateErrors = Object.freeze([
  ...frameworkErrorCodes,
  cliErrorCodes.localizationInvalid,
  cliErrorCodes.packInvalid,
  "validate.config-invalid",
]);

function flattenValidationReport(report: {
  errors: readonly ValidationIssue[];
  warnings: readonly ValidationIssue[];
  infos: readonly ValidationIssue[];
}): JsonValue[] {
  return [...report.errors, ...report.warnings, ...report.infos].map((diagnostic) => ({
    ...diagnostic,
  }));
}

function diagnosticSnapshotPath(packRoot: string, snapshotPath: string): string {
  const path = relative(packRoot, snapshotPath);
  if (path === "" || path.split(sep).includes("..")) return ".";
  return path.split(sep).join("/");
}

async function resolveUserWarnBroadTriggerPaths(readConfig?: ConfigReader): Promise<boolean> {
  try {
    const settings = await loadValidateSettings({}, readConfig);
    return settings.warnBroadTriggerPaths;
  } catch (error) {
    if (error instanceof ConfigError) {
      throw new CliError("validate.config-invalid", error.message, undefined, { cause: error });
    }
    throw error;
  }
}

async function resolveEnclosingProjectWarnBroadTriggerPaths(
  packRoot: string,
): Promise<boolean | undefined> {
  const snapshot = await resolveProjectContext({
    startDirectory: dirname(packRoot),
    storageRoot: { rootPath: join(packRoot, ".validate-store") },
    store: {
      async readEffectivePracticeSnapshot() {
        return { practices: [] };
      },
    },
  }).catch(() => undefined);
  return snapshot?.effectiveConfig.validate?.warnBroadTriggerPaths;
}

async function validatePack(
  packRoot: string,
  userWarnBroadTriggerPaths: boolean,
): Promise<CommandResult<JsonValue>> {
  const projectWarnBroad = await resolveEnclosingProjectWarnBroadTriggerPaths(packRoot);
  const warnBroadTriggerPaths = projectWarnBroad ?? userWarnBroadTriggerPaths;
  let decoded;
  try {
    decoded = await decodePackDirectory(packRoot, defaultPackDirectoryLimits, {
      warnBroadTriggerPaths,
    });
  } catch (error) {
    if (error instanceof PackValidationError)
      return {
        data: {
          pack: { valid: false, diagnostics: flattenValidationReport(error.report) },
          localization: { locales: [] },
        },
        exitCode: 1,
      };
    if (
      error instanceof SnapshotFormatError ||
      error instanceof InvalidSourcePathError ||
      error instanceof InvalidResourcePathError
    )
      return {
        data: {
          pack: {
            valid: false,
            diagnostics: [
              {
                level: "error",
                code: "snapshot.invalid",
                path:
                  error instanceof SnapshotFormatError
                    ? diagnosticSnapshotPath(packRoot, error.snapshotPath)
                    : ".",
                message: "Pack directory structure is invalid.",
              },
            ],
          },
          localization: { locales: [] },
        },
        exitCode: 1,
      };
    throw error;
  }
  const i18nMeta = await lstat(join(packRoot, "i18n")).catch(() => undefined);
  if (i18nMeta?.isSymbolicLink()) {
    throw new CliError(cliErrorCodes.localizationInvalid, "i18n must not be a symbolic link.");
  }
  if (i18nMeta === undefined || !i18nMeta.isDirectory()) {
    return {
      data: {
        pack: {
          valid: true,
          diagnostics: decoded.diagnostics.map((diagnostic) => ({ ...diagnostic })),
        },
        localization: { locales: [] },
      },
      exitCode: 0,
    };
  }
  const files = await discoverPackFiles(packRoot);
  assertCanonicalLocaleDirectories(files);
  assertLocalizedMarkdown(files);
  const manifest = await loadManifest(packRoot);
  const locales = new Set<string>([
    ...files.localized.keys(),
    ...(manifest === undefined ? [] : Object.keys(manifest.locales)),
  ]);
  const localeResults = [];
  let localizationProblems = false;
  if (locales.size > 0) {
    const digests = await canonicalDigests(files.canonical);
    const total = files.canonical.size;
    for (const locale of [...locales].sort()) {
      const state = analyzeLocalizationState({
        canonicalDigests: digests,
        entries: manifest?.locales[locale]?.entries ?? [],
        localizedPaths: [...localizedForLocale(files, locale).keys()],
      });
      localizationProblems ||=
        state.stale.length > 0 || state.missing.length > 0 || state.orphaned.length > 0;
      localeResults.push({
        locale,
        total,
        localized: total - state.missing.length,
        ...state,
      });
    }
  }
  return {
    data: {
      pack: {
        valid: true,
        diagnostics: decoded.diagnostics.map((diagnostic) => ({ ...diagnostic })),
      },
      localization: { locales: localeResults },
    },
    exitCode: localizationProblems ? 1 : 0,
  };
}

async function isProjectRoot(path: string): Promise<boolean> {
  const marker = await lstat(join(path, ".lorelum")).catch(() => undefined);
  return marker?.isDirectory() === true && !marker.isSymbolicLink();
}

function projectDiagnostics(
  snapshot: NonNullable<Awaited<ReturnType<typeof resolveProjectContext>>>,
): JsonValue[] {
  return snapshot.warnings.map((warning) => {
    const prefix = `layers/${warning.layerDepth}`;
    if (warning.code === "config.invalid") {
      return {
        level: "error",
        code: "project.config.invalid",
        path: `${prefix}/.lorelum/config.yaml`,
        message: "Project layer configuration is invalid and was ignored by ordinary query.",
      };
    }
    if (warning.code === "pack.invalid" || warning.code === "source.unsafe") {
      return {
        level: "error",
        code: warning.code === "pack.invalid" ? "project.pack.invalid" : "project.source.unsafe",
        path:
          warning.packName === undefined
            ? `${prefix}/.lorelum/packs`
            : `${prefix}/.lorelum/packs/${warning.packName}`,
        message: "Project Pack source is invalid or unsafe and was ignored by ordinary query.",
      };
    }
    return {
      level: "error",
      code: "project.practice.invalid",
      path:
        warning.packName === undefined
          ? `${prefix}/.lorelum/packs`
          : `${prefix}/.lorelum/packs/${warning.packName}/practices/${warning.practiceId ?? "unknown"}`,
      message: "Project Practice is invalid and was ignored by ordinary query.",
    };
  });
}

async function validateProject(
  projectRoot: string,
  userWarnBroadTriggerPaths: boolean,
): Promise<CommandResult<JsonValue>> {
  try {
    const snapshot = await resolveProjectContext({
      projectRoot,
      storageRoot: { rootPath: join(projectRoot, ".lorelum", ".validate-store") },
      store: {
        async readEffectivePracticeSnapshot() {
          return { practices: [] };
        },
      },
    });
    if (snapshot === undefined) throw new InvalidProjectRootError();
    const diagnostics = projectDiagnostics(snapshot);
    const warnBroadTriggerPaths =
      snapshot.effectiveConfig.validate?.warnBroadTriggerPaths ?? userWarnBroadTriggerPaths;
    if (warnBroadTriggerPaths) {
      for (const effective of snapshot.practices) {
        const paths = effective.practice.triggers?.paths;
        if (paths === undefined) continue;
        const activeSource = snapshot.sources.find(
          (source) =>
            source.status === "active" &&
            source.scope === "project" &&
            source.practiceId === effective.practiceId,
        );
        if (activeSource === undefined) continue;
        paths.forEach((pattern, index) => {
          if (isBroadTriggerPath(pattern)) {
            diagnostics.push({
              level: "warning",
              code: "broad-trigger-path",
              path: `layers/${activeSource.layerDepth ?? 0}/.lorelum/packs/${activeSource.packName}/${activeSource.sourcePath ?? effective.practiceId}#triggers.paths[${index}]`,
              message: `trigger path "${pattern}" is overly broad; prefer a narrowing directory/filename or rely on applies_when (disable via validate.warnBroadTriggerPaths: false)`,
            });
          }
        });
      }
    }
    const hasError = diagnostics.some(
      (entry) =>
        typeof entry === "object" &&
        entry !== null &&
        !Array.isArray(entry) &&
        "level" in entry &&
        entry.level === "error",
    );
    return {
      data: {
        project: {
          valid: !hasError,
          state: snapshot.state,
          diagnostics,
        },
      },
      exitCode: hasError ? 1 : 0,
    };
  } catch (error) {
    if (!(error instanceof InvalidProjectRootError)) throw error;
    return {
      data: {
        project: {
          valid: false,
          state: "degraded",
          diagnostics: [
            {
              level: "error",
              code: "project.root.invalid",
              path: ".",
              message: "Project root must directly contain a safe .lorelum directory.",
            },
          ],
        },
      },
      exitCode: 1,
    };
  }
}

export function createValidateCommand(): CommandDefinition {
  return {
    name: "validate",
    summary: "Validate a Pack and report localization state.",
    positionals: [{ name: "pack-root", required: true }],
    options: [],
    resultSchema: validateResultSchema,
    errorCodes: validateErrors,
    exitCodes: [0, 1, 2],
    async handler({ positionals, readConfig }) {
      try {
        const root = positionals[0]!;
        const userWarnBroad = await resolveUserWarnBroadTriggerPaths(readConfig);
        return (await isProjectRoot(root))
          ? await validateProject(root, userWarnBroad)
          : await validatePack(root, userWarnBroad);
      } catch (error) {
        visibleLocalizationError(error);
      }
    },
  };
}
