import { realpath } from "node:fs/promises";
import { resolve } from "node:path";

import {
  ConfigError,
  loadTriggerSettings,
  type ConfigFailure,
  type ConfigRule,
  type LoadConfigOptions,
} from "@lorelum/config";
import {
  InvalidProjectRootError,
  StoreBusyError,
  StoreRecoveryRequiredError,
  canonicalTargetPath,
  evaluateDeterministicTriggers,
  toRelativePosixPath,
  type LocalStore,
  type StorageRoot,
  type TriggerEvaluationResult,
} from "@lorelum/engine";
import { TRIGGER_EVENTS, type TriggerEvent } from "@lorelum/format/primitives";

import type { JsonSchema, JsonValue } from "../output/protocol.js";
import type { TextRenderer } from "../output/render.js";
import { resolveProjectInvocationOptions } from "../project-context/service.js";
import type { CommandDefinition } from "../registry.js";
import {
  CliError,
  cliErrorCodes,
  frameworkErrorCodes,
  invalidInvocationError,
} from "../runtime/errors.js";
import {
  HOST_KEYS,
  parseSessionRef,
  sessionRefFromEnvironment,
  type SessionRef,
} from "../runtime/session-ref.js";
import { resolveInvocationStorageRoot } from "../store/storage-root.js";

export interface TriggerExplainCommandServices {
  readonly store: Pick<
    LocalStore,
    "readTriggeredPracticesSnapshot" | "readEffectivePracticesAtSnapshot"
  >;
  readonly storageRoot: StorageRoot;
  readonly configOptions?: LoadConfigOptions;
  readonly sessionsDirectory?: string;
  readonly environment?: () => Readonly<Record<string, string | undefined>>;
  readonly workingDirectory?: () => string;
}

const TRIGGER_EVENT_SET: ReadonlySet<string> = new Set(TRIGGER_EVENTS);

const deliveredItemSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "practiceId",
    "contentDigest",
    "title",
    "packName",
    "origin",
    "requestedMode",
    "effectiveMode",
    "charsInjected",
  ],
  properties: {
    practiceId: { type: "string" },
    contentDigest: { type: "string" },
    title: { type: "string" },
    packName: { type: "string" },
    resolvedByPack: { type: "string" },
    origin: { enum: ["store", "project"] },
    layerDepth: { type: "integer" },
    matchedEvent: { enum: [...TRIGGER_EVENTS] },
    matchedPaths: { type: "array", items: { type: "string" } },
    requestedMode: { enum: ["hint", "inject", "gate"] },
    effectiveMode: { enum: ["hint", "inject", "gate"] },
    downgradedFrom: { enum: ["hint", "inject", "gate"] },
    downgradedReason: {
      enum: [
        "paths-no-gate",
        "delivery-no-inject",
        "budget",
        "snapshot-changed",
        "audit-unreadable",
        "gate-fail-open",
      ],
    },
    charsInjected: { type: "integer" },
    storeReadRequiresNoProject: { type: "boolean" },
  },
};

const skippedItemSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["practiceId", "contentDigest", "title", "packName", "origin", "reason"],
  properties: {
    practiceId: { type: "string" },
    contentDigest: { type: "string" },
    title: { type: "string" },
    packName: { type: "string" },
    origin: { enum: ["store", "project"] },
    layerDepth: { type: "integer" },
    matchedEvent: { enum: [...TRIGGER_EVENTS] },
    matchedPaths: { type: "array", items: { type: "string" } },
    reason: {
      enum: [
        "untrusted-project",
        "policy-off",
        "not-read-in-session",
        "already-read",
        "hint-dropped",
        "already-triggered",
        "turn-retry",
      ],
    },
  },
};

const triggerExplainResultSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "signal",
    "auditState",
    "shortCircuited",
    "wouldGate",
    "delivered",
    "skipped",
    "budget",
  ],
  properties: {
    signal: {
      type: "object",
      additionalProperties: false,
      required: ["paths", "outsideWorkspaceCount"],
      properties: {
        event: { enum: [...TRIGGER_EVENTS] },
        paths: { type: "array", items: { type: "string" } },
        outsideWorkspaceCount: { type: "integer" },
      },
    },
    session: {
      type: "object",
      additionalProperties: false,
      required: ["hostKey", "sessionId"],
      properties: {
        hostKey: { type: "string" },
        sessionId: { type: "string" },
      },
    },
    auditState: { enum: ["absent", "ready", "unreadable", "write-failed"] },
    shortCircuited: { type: "boolean" },
    wouldGate: { type: "boolean" },
    delivered: { type: "array", items: deliveredItemSchema },
    skipped: { type: "array", items: skippedItemSchema },
    budget: {
      type: "object",
      additionalProperties: false,
      required: [
        "evaluationInjectedChars",
        "maxCharsPerEvaluation",
        "phaseInjectedCharsBefore",
        "phaseInjectedCharsAfter",
        "maxCharsPerPhase",
        "maxCharsPerPractice",
      ],
      properties: {
        evaluationInjectedChars: { type: "integer" },
        maxCharsPerEvaluation: { type: "integer" },
        phaseInjectedCharsBefore: { type: "integer" },
        phaseInjectedCharsAfter: { type: "integer" },
        maxCharsPerPhase: { type: "integer" },
        maxCharsPerPractice: { type: "integer" },
      },
    },
  },
};

function optionString(
  options: Readonly<Record<string, unknown>>,
  name: string,
): string | undefined {
  const value = options[name];
  return typeof value === "string" ? value : undefined;
}

function resolveOptionalSession(
  options: Readonly<Record<string, unknown>>,
  environment: Readonly<Record<string, string | undefined>>,
): SessionRef | undefined {
  const explicitHost = optionString(options, "host");
  const explicitSession = optionString(options, "session");
  if (explicitHost !== undefined || explicitSession !== undefined) {
    if (explicitHost === undefined || explicitSession === undefined) {
      throw invalidInvocationError(
        "Pass both --host <host-key> and --session <session-id> together, or omit both.",
      );
    }
    const parsed = parseSessionRef(explicitHost, explicitSession);
    if (parsed === undefined) {
      throw invalidInvocationError(
        "Provide a supported --host and a single-segment safe --session ID.",
      );
    }
    return parsed;
  }
  return sessionRefFromEnvironment(environment);
}

function redactedRuleText(rule: ConfigRule | undefined): string {
  if (rule === undefined) return "a valid value";
  switch (rule.kind) {
    case "integer":
      return `an integer from ${rule.minimum} through ${rule.maximum}`;
    case "positive-decimal-integer-without-leading-zeros":
      return "a positive decimal integer";
    case "enum":
      return `one of ${rule.values.map((v) => JSON.stringify(v)).join(", ")}`;
    case "shape":
      return rule.expected === "object" || rule.expected === "array"
        ? `an ${rule.expected}`
        : `a ${rule.expected}`;
    case "non-empty-absolute-path":
      return "a non-empty absolute path";
    case "trusted-project-root":
      return "a non-empty absolute project directory path (not the filesystem root or home directory)";
    case "https-url-without-credentials-or-fragment":
      return "an HTTPS URL without credentials or a fragment";
    case "max-bytes":
      return `no more than ${rule.maximum} bytes`;
  }
}

/**
 * Build a public, path-redacted error message from structured `ConfigFailure`.
 * Never echoes filesystem config paths or raw user values.
 */
function formatRedactedTriggerConfigFailure(failure: ConfigFailure | undefined): string {
  if (failure === undefined) {
    return "The user Lorelum configuration file is invalid or unreadable.";
  }
  if (failure.kind === "document") {
    switch (failure.reason) {
      case "yaml-syntax": {
        const loc =
          failure.location === undefined
            ? ""
            : ` at line ${failure.location.line}, column ${failure.location.column}`;
        return `Invalid YAML${loc} in user configuration (~/.lorelum/config.yaml).`;
      }
      case "unreadable":
        return "The user configuration file (~/.lorelum/config.yaml) could not be read.";
      case "not-file":
        return "The user configuration path (~/.lorelum/config.yaml) is not a regular file.";
      case "too-large":
        return "The user configuration file (~/.lorelum/config.yaml) exceeds the allowed size.";
      case "root-shape":
        return "The user configuration document (~/.lorelum/config.yaml) must be a YAML object.";
    }
  }
  if (failure.reason === "unknown-key") {
    return `Unknown trigger setting ${failure.subject} in ~/.lorelum/config.yaml.`;
  }
  const received = failure.receivedType === undefined ? "" : ` (received ${failure.receivedType})`;
  return `Invalid ${failure.subject}: must be ${redactedRuleText(failure.rule)}${received}. Correct or remove ${failure.subject} in ~/.lorelum/config.yaml.`;
}

async function redactSignalPaths(
  rawPaths: readonly string[],
  workspaceRoot: string,
): Promise<{ readonly paths: readonly string[]; readonly outsideWorkspaceCount: number }> {
  const canonicalRoot = await realpath(workspaceRoot).catch(() => resolve(workspaceRoot));
  const paths: string[] = [];
  let outsideWorkspaceCount = 0;

  for (const raw of rawPaths) {
    // Reuse Engine's nearest-existing-ancestor canonicalTargetPath so symlinked missing paths match identically.
    // eslint-disable-next-line no-await-in-loop -- small CLI argument list
    const resolved = await canonicalTargetPath(raw, canonicalRoot);
    const rel = toRelativePosixPath(canonicalRoot, resolved);
    if (rel === undefined) {
      outsideWorkspaceCount += 1;
    } else {
      paths.push(rel);
    }
  }

  return { paths, outsideWorkspaceCount };
}

function buildRedactedExplainDto(args: {
  readonly event?: TriggerEvent;
  readonly signalPaths: readonly string[];
  readonly outsideWorkspaceCount: number;
  readonly session?: SessionRef;
  readonly result: TriggerEvaluationResult;
}): Readonly<Record<string, JsonValue>> {
  const { result } = args;
  return {
    signal: {
      ...(args.event === undefined ? {} : { event: args.event }),
      paths: [...args.signalPaths],
      outsideWorkspaceCount: args.outsideWorkspaceCount,
    },
    ...(args.session === undefined
      ? {}
      : { session: { hostKey: args.session.hostKey, sessionId: args.session.sessionId } }),
    auditState: result.auditState,
    shortCircuited: result.shortCircuited,
    wouldGate: result.wouldGate,
    delivered: result.delivered.map((item) => ({
      practiceId: item.practiceId,
      contentDigest: item.contentDigest,
      title: item.title,
      packName: item.packName,
      ...(item.resolvedByPack === undefined ? {} : { resolvedByPack: item.resolvedByPack }),
      origin: item.origin,
      ...(item.layerDepth === undefined ? {} : { layerDepth: item.layerDepth }),
      ...(item.matchedEvent === undefined ? {} : { matchedEvent: item.matchedEvent }),
      ...(item.matchedPaths === undefined ? {} : { matchedPaths: [...item.matchedPaths] }),
      requestedMode: item.requestedMode,
      effectiveMode: item.effectiveMode,
      ...(item.downgradedFrom === undefined ? {} : { downgradedFrom: item.downgradedFrom }),
      ...(item.downgradedReason === undefined ? {} : { downgradedReason: item.downgradedReason }),
      charsInjected: item.charsInjected,
      ...(item.storeReadRequiresNoProject === true ? { storeReadRequiresNoProject: true } : {}),
    })),
    skipped: result.skipped.map((item) => ({
      practiceId: item.practiceId,
      contentDigest: item.contentDigest,
      title: item.title,
      packName: item.packName,
      origin: item.origin,
      ...(item.layerDepth === undefined ? {} : { layerDepth: item.layerDepth }),
      ...(item.matchedEvent === undefined ? {} : { matchedEvent: item.matchedEvent }),
      ...(item.matchedPaths === undefined ? {} : { matchedPaths: [...item.matchedPaths] }),
      reason: item.reason,
    })),
    budget: {
      evaluationInjectedChars: result.budget.evaluationInjectedChars,
      maxCharsPerEvaluation: result.budget.maxCharsPerEvaluation,
      phaseInjectedCharsBefore: result.budget.phaseInjectedCharsBefore,
      phaseInjectedCharsAfter: result.budget.phaseInjectedCharsAfter,
      maxCharsPerPhase: result.budget.maxCharsPerPhase,
      maxCharsPerPractice: result.budget.maxCharsPerPractice,
    },
  };
}

function isRecord(value: JsonValue | undefined): value is Readonly<Record<string, JsonValue>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const renderExplainText: TextRenderer = (data, fallback) => {
  if (
    !isRecord(data) ||
    !isRecord(data.signal) ||
    !Array.isArray(data.delivered) ||
    !Array.isArray(data.skipped) ||
    !isRecord(data.budget)
  ) {
    return fallback(data);
  }

  const lines: string[] = ["Trigger explain (read-only, no audit written)"];

  const signalParts: string[] = [];
  if (typeof data.signal.event === "string") signalParts.push(`event=${data.signal.event}`);
  if (Array.isArray(data.signal.paths) && data.signal.paths.length > 0) {
    signalParts.push(`paths=[${data.signal.paths.map(String).join(", ")}]`);
  }
  if (
    typeof data.signal.outsideWorkspaceCount === "number" &&
    data.signal.outsideWorkspaceCount > 0
  ) {
    signalParts.push(`outsideWorkspace=${data.signal.outsideWorkspaceCount}`);
  }
  lines.push(`Signal: ${signalParts.join(", ") || "(none)"}`);

  if (isRecord(data.session)) {
    lines.push(
      `Session: ${String(data.session.hostKey)}/${String(data.session.sessionId)} (audit: ${String(data.auditState)})`,
    );
  } else {
    lines.push(`Session: none (audit: ${String(data.auditState)})`);
  }

  if (data.shortCircuited === true) {
    lines.push("", "Policy short-circuited: all trigger rules are off for this signal.");
  }

  if (data.delivered.length > 0) {
    lines.push("", `Delivered (${data.delivered.length}):`);
    for (const raw of data.delivered) {
      if (!isRecord(raw)) continue;
      const downgrade =
        typeof raw.downgradedReason === "string"
          ? `, downgraded from ${String(raw.downgradedFrom ?? raw.requestedMode)}: ${raw.downgradedReason}`
          : "";
      const packLabel =
        typeof raw.resolvedByPack === "string" && raw.resolvedByPack !== raw.packName
          ? `${String(raw.packName)} via ${raw.resolvedByPack}`
          : String(raw.packName);
      const layer = typeof raw.layerDepth === "number" ? `, layer ${raw.layerDepth}` : "";
      lines.push(
        `- [${String(raw.effectiveMode)}] ${String(raw.practiceId)} (pack: ${packLabel}, ${String(raw.origin)}${layer}${downgrade})`,
      );
      const matchParts: string[] = [];
      if (typeof raw.matchedEvent === "string") matchParts.push(`event=${raw.matchedEvent}`);
      if (Array.isArray(raw.matchedPaths) && raw.matchedPaths.length > 0) {
        matchParts.push(`paths=[${raw.matchedPaths.map(String).join(", ")}]`);
      }
      if (matchParts.length > 0) lines.push(`  Matched: ${matchParts.join(", ")}`);
      if (raw.storeReadRequiresNoProject === true) {
        lines.push(
          `  Note: shadowed by untrusted project; read via \`lore get ${String(raw.practiceId)} --no-project\``,
        );
      }
    }
  } else if (data.shortCircuited !== true) {
    lines.push("", "Delivered (0)");
  }

  if (data.skipped.length > 0) {
    lines.push("", `Skipped (${data.skipped.length}):`);
    for (const raw of data.skipped) {
      if (!isRecord(raw)) continue;
      const layer = typeof raw.layerDepth === "number" ? `, layer ${raw.layerDepth}` : "";
      lines.push(
        `- [${String(raw.reason)}] ${String(raw.practiceId)} (pack: ${String(raw.packName)}, ${String(raw.origin)}${layer})`,
      );
    }
  }

  lines.push(
    "",
    `Budget: evaluation=${String(data.budget.evaluationInjectedChars)}/${String(data.budget.maxCharsPerEvaluation)} chars, phase=${String(data.budget.phaseInjectedCharsAfter)}/${String(data.budget.maxCharsPerPhase)} chars (wouldGate=${String(data.wouldGate)})`,
  );

  return lines.join("\n");
};

/** Offline read-only diagnostic command for previewing trigger policy evaluation. */
export function createTriggerExplainCommand(
  services: TriggerExplainCommandServices,
): CommandDefinition {
  const readEnvironment = services.environment ?? (() => process.env);
  const readCwd = services.workingDirectory ?? (() => process.cwd());

  return {
    name: "trigger.explain",
    summary:
      "Explain offline deterministic trigger matches, policy overrides, trust filtering, and budget downgrades without writing audit records.",
    positionals: [{ name: "paths", required: false, variadic: true }],
    options: [
      {
        longFlag: "--event",
        description: "Deterministic trigger event checkpoint to evaluate.",
        value: { name: "event", required: true },
        optionRequired: false,
        values: [...TRIGGER_EVENTS],
      },
      {
        longFlag: "--workspace",
        description: "Workspace directory used to resolve relative paths and ProjectContext.",
        value: { name: "dir", required: true },
        optionRequired: false,
      },
      {
        longFlag: "--host",
        description:
          "Optional host key to inspect read/trigger session state (pair with --session).",
        value: { name: "host-key", required: true },
        optionRequired: false,
        values: [...HOST_KEYS],
      },
      {
        longFlag: "--session",
        description:
          "Optional session ID to inspect read/trigger session state (pair with --host).",
        value: { name: "session-id", required: true },
        optionRequired: false,
      },
    ],
    textRenderer: renderExplainText,
    resultSchema: triggerExplainResultSchema,
    errorCodes: [
      ...frameworkErrorCodes,
      cliErrorCodes.triggerConfigInvalid,
      cliErrorCodes.storeBusy,
      cliErrorCodes.storeRecoveryRequired,
    ],
    exitCodes: [0, 2],
    usesStoreRoot: true,
    help: {
      notes: [
        "Pass --event <event>, one or more file paths, or both. Never starts Backend or writes auto-triggers.jsonl.",
        "Reuses LORELUM_HOST_KEY and LORELUM_HOST_SESSION_ID when set; pass --host and --session together to inspect another session.",
      ],
      examples: [
        { args: ["--event", "before_commit", "migrations/001.sql"] },
        { args: ["--event", "before_delivery", "--json"] },
      ],
    },
    async handler(invocation) {
      const rawEvent = optionString(invocation.options, "event");
      if (rawEvent !== undefined && !TRIGGER_EVENT_SET.has(rawEvent)) {
        throw invalidInvocationError(
          `--event must be one of ${TRIGGER_EVENTS.join(", ")}. Run lore trigger explain --help for usage.`,
        );
      }
      const event = rawEvent as TriggerEvent | undefined;
      const rawPaths = invocation.positionals.filter((p) => p.length > 0);
      if (event === undefined && rawPaths.length === 0) {
        throw invalidInvocationError(
          "Provide --event <event> and/or at least one file path. Run lore trigger explain --help for usage.",
        );
      }

      const cwd = readCwd();
      const rawWorkspace = optionString(invocation.options, "workspace");
      if (
        invocation.options.workspace !== undefined &&
        (rawWorkspace === undefined || rawWorkspace.length === 0)
      ) {
        throw invalidInvocationError("--workspace must be a non-empty directory path.");
      }
      const workspaceRoot = rawWorkspace === undefined ? cwd : resolve(cwd, rawWorkspace);
      const session = resolveOptionalSession(invocation.options, readEnvironment());
      const storageRoot = resolveInvocationStorageRoot(
        invocation.options.storeRoot,
        services.storageRoot,
      );
      const projectOptions = resolveProjectInvocationOptions(invocation.options, workspaceRoot);

      let policy;
      try {
        policy = await loadTriggerSettings(
          services.configOptions,
          services.configOptions === undefined ? invocation.readConfig : undefined,
        );
      } catch (error) {
        if (error instanceof ConfigError) {
          throw new CliError(
            cliErrorCodes.triggerConfigInvalid,
            formatRedactedTriggerConfigFailure(error.failure),
            undefined,
            { cause: error },
          );
        }
        throw error;
      }

      try {
        const result = await evaluateDeterministicTriggers({
          policy,
          signal: {
            ...(event === undefined ? {} : { event }),
            ...(rawPaths.length === 0 ? {} : { filePaths: rawPaths }),
          },
          store: services.store,
          storageRoot,
          workspaceRoot,
          ...(projectOptions.projectRoot === undefined
            ? {}
            : { projectRoot: projectOptions.projectRoot }),
          noProject: projectOptions.noProject,
          ...(session === undefined ? {} : { session }),
          ...(services.sessionsDirectory === undefined
            ? {}
            : { sessionsDirectory: services.sessionsDirectory }),
          recordAudit: false,
          includeUntrustedDiagnostics: true,
        });

        const redactedSignal = await redactSignalPaths(
          rawPaths,
          result.resolvedWorkspaceRoot ?? workspaceRoot,
        );

        return {
          data: buildRedactedExplainDto({
            ...(event === undefined ? {} : { event }),
            signalPaths: redactedSignal.paths,
            outsideWorkspaceCount: redactedSignal.outsideWorkspaceCount,
            ...(session === undefined ? {} : { session }),
            result,
          }),
        };
      } catch (error) {
        if (error instanceof StoreBusyError) {
          throw new CliError(cliErrorCodes.storeBusy, "The local Pack store is busy.", undefined, {
            cause: error,
          });
        }
        if (error instanceof StoreRecoveryRequiredError) {
          throw new CliError(
            cliErrorCodes.storeRecoveryRequired,
            "The local Pack store requires recovery.",
            undefined,
            { cause: error },
          );
        }
        if (error instanceof InvalidProjectRootError) {
          throw invalidInvocationError("--project-root must point to a valid project directory.", {
            cause: error,
          });
        }
        throw error;
      }
    },
  };
}
