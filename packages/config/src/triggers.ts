import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, parse, resolve } from "node:path";

import { ID_REGEX, PACK_NAME_REGEX, type TriggerEvent } from "@lorelum/format/primitives";

import { loadConfig, type ConfigReader, type LoadConfigOptions } from "./document/load";
import { ConfigError, configValueType, type ConfigSource } from "./failure";
import { resolveLorelumPaths } from "./paths/lorelum";

export const TRIGGER_BASE_MODES = ["off", "hint", "inject", "auto"] as const;
export type TriggerBaseMode = (typeof TRIGGER_BASE_MODES)[number];

export const TRIGGER_EVENT_MODES = ["off", "hint", "inject", "gate", "auto"] as const;
export type TriggerEventMode = (typeof TRIGGER_EVENT_MODES)[number];

export const DELIVERY_REVIEW_SCOPES = ["read-only", "all"] as const;
export type DeliveryReviewScope = (typeof DELIVERY_REVIEW_SCOPES)[number];

export const DELIVERY_REVIEW_MODES = ["hint", "gate"] as const;
export type DeliveryReviewMode = (typeof DELIVERY_REVIEW_MODES)[number];

export const MAX_TRIGGER_BUDGET_CHARS = 100_000;

export interface DeliveryReviewPolicy {
  readonly scope: DeliveryReviewScope;
  readonly mode: DeliveryReviewMode;
}

export interface TriggerBudgetSettings {
  readonly maxCharsPerPractice: number;
  readonly maxCharsPerEvaluation: number;
  readonly maxCharsPerPhase: number;
}

export interface TriggerEventsPolicy {
  readonly before_commit?: TriggerEventMode;
  readonly before_push?: TriggerEventMode;
  readonly before_delivery?: "off" | DeliveryReviewPolicy;
}

export interface TriggerPolicySettings {
  readonly mode: TriggerBaseMode;
  readonly events: TriggerEventsPolicy;
  readonly paths?: TriggerBaseMode;
  readonly packs: Readonly<Record<string, TriggerEventMode>>;
  readonly practices: Readonly<Record<string, TriggerEventMode>>;
  readonly trustedProjects: readonly string[];
  readonly budget: TriggerBudgetSettings;
}

export interface TriggerPolicySignal {
  readonly event?: TriggerEvent;
  readonly filePaths?: readonly string[];
}

export const DEFAULT_TRIGGER_BUDGET: TriggerBudgetSettings = Object.freeze({
  maxCharsPerPractice: 1_800,
  maxCharsPerEvaluation: 2_400,
  maxCharsPerPhase: 8_000,
});

export const DEFAULT_TRIGGER_SETTINGS: TriggerPolicySettings = Object.freeze({
  mode: "off",
  events: Object.freeze({}),
  packs: Object.freeze({}),
  practices: Object.freeze({}),
  trustedProjects: Object.freeze([]),
  budget: DEFAULT_TRIGGER_BUDGET,
});

const TOP_LEVEL_KEYS = new Set([
  "mode",
  "events",
  "paths",
  "packs",
  "practices",
  "trustedProjects",
  "budget",
]);
const EVENT_KEYS = new Set(["before_commit", "before_push", "before_delivery"]);
const DELIVERY_REVIEW_KEYS = new Set(["scope", "mode"]);
const BUDGET_KEYS = new Set(["maxCharsPerPractice", "maxCharsPerEvaluation", "maxCharsPerPhase"]);
const BASE_MODE_SET: ReadonlySet<string> = new Set(TRIGGER_BASE_MODES);
const EVENT_MODE_SET: ReadonlySet<string> = new Set(TRIGGER_EVENT_MODES);
const DELIVERY_SCOPE_SET: ReadonlySet<string> = new Set(DELIVERY_REVIEW_SCOPES);
const DELIVERY_MODE_SET: ReadonlySet<string> = new Set(DELIVERY_REVIEW_MODES);
// eslint-disable-next-line no-control-regex -- reject NUL and control characters in trusted paths
const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function configSource(options: LoadConfigOptions): ConfigSource {
  return {
    kind: "file",
    path: options.filePath ?? resolveLorelumPaths(options.homeDirectory).configFile,
  };
}

function invalid(failure: Extract<ConfigError["failure"], { kind: "setting" }>): never {
  throw new ConfigError(failure);
}

function failShape(
  source: ConfigSource,
  subject: string,
  expected: "object" | "array" | "boolean" | "string",
  value: unknown,
): never {
  const receivedType = configValueType(value);
  invalid({
    kind: "setting",
    source,
    subject,
    reason: "type",
    rule: { kind: "shape", expected },
    ...(receivedType === undefined ? {} : { receivedType }),
  });
}

function failEnum(
  source: ConfigSource,
  subject: string,
  values: readonly string[],
  value: unknown,
): never {
  const receivedType = configValueType(value);
  invalid({
    kind: "setting",
    source,
    subject,
    reason: "enum",
    rule: { kind: "enum", values },
    ...(receivedType === undefined ? {} : { receivedType }),
    ...(typeof value === "string" || typeof value === "number" || typeof value === "boolean"
      ? { receivedScalar: value }
      : {}),
  });
}

function rejectUnknownKeys(
  source: ConfigSource,
  prefix: string,
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      invalid({
        kind: "setting",
        source,
        subject: prefix,
        reason: "unknown-key",
      });
    }
  }
}

function parseBaseMode(source: ConfigSource, subject: string, value: unknown): TriggerBaseMode {
  if (typeof value !== "string" || !BASE_MODE_SET.has(value)) {
    failEnum(source, subject, TRIGGER_BASE_MODES, value);
  }
  return value as TriggerBaseMode;
}

function parseEventMode(source: ConfigSource, subject: string, value: unknown): TriggerEventMode {
  if (typeof value !== "string" || !EVENT_MODE_SET.has(value)) {
    failEnum(source, subject, TRIGGER_EVENT_MODES, value);
  }
  return value as TriggerEventMode;
}

function parseDeliveryReview(source: ConfigSource, value: unknown): "off" | DeliveryReviewPolicy {
  if (value === "off") return "off";
  if (!isRecord(value)) {
    failShape(source, "triggers.events.before_delivery", "object", value);
  }
  rejectUnknownKeys(source, "triggers.events.before_delivery", value, DELIVERY_REVIEW_KEYS);
  const scope = value.scope;
  if (typeof scope !== "string" || !DELIVERY_SCOPE_SET.has(scope)) {
    failEnum(source, "triggers.events.before_delivery.scope", DELIVERY_REVIEW_SCOPES, scope);
  }
  const mode = value.mode;
  if (mode !== undefined && (typeof mode !== "string" || !DELIVERY_MODE_SET.has(mode))) {
    failEnum(source, "triggers.events.before_delivery.mode", DELIVERY_REVIEW_MODES, mode);
  }
  return Object.freeze({
    scope: scope as DeliveryReviewScope,
    mode: (mode ?? "hint") as DeliveryReviewMode,
  });
}

function parseEvents(source: ConfigSource, raw: unknown): TriggerEventsPolicy {
  if (raw === undefined) return DEFAULT_TRIGGER_SETTINGS.events;
  if (!isRecord(raw)) failShape(source, "triggers.events", "object", raw);
  rejectUnknownKeys(source, "triggers.events", raw, EVENT_KEYS);

  const before_commit =
    raw.before_commit === undefined
      ? undefined
      : parseEventMode(source, "triggers.events.before_commit", raw.before_commit);
  const before_push =
    raw.before_push === undefined
      ? undefined
      : parseEventMode(source, "triggers.events.before_push", raw.before_push);
  const before_delivery =
    raw.before_delivery === undefined
      ? undefined
      : parseDeliveryReview(source, raw.before_delivery);

  return Object.freeze({
    ...(before_commit === undefined ? {} : { before_commit }),
    ...(before_push === undefined ? {} : { before_push }),
    ...(before_delivery === undefined ? {} : { before_delivery }),
  });
}

function parseModeMap(
  source: ConfigSource,
  subject: string,
  raw: unknown,
  keyPattern: RegExp,
): Readonly<Record<string, TriggerEventMode>> {
  if (raw === undefined)
    return Object.freeze(Object.create(null) as Record<string, TriggerEventMode>);
  if (!isRecord(raw)) failShape(source, subject, "object", raw);
  const result = Object.create(null) as Record<string, TriggerEventMode>;
  for (const [key, value] of Object.entries(raw)) {
    if (!keyPattern.test(key)) {
      invalid({
        kind: "setting",
        source,
        subject: `${subject}.<invalid-key>`,
        reason: "format",
      });
    }
    result[key] = parseEventMode(source, `${subject}.${key}`, value);
  }
  return Object.freeze(result);
}

function normalizePathForCompare(pathValue: string): string {
  const resolved = resolve(pathValue);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

async function canonicalPathOrResolved(pathValue: string): Promise<string> {
  return realpath(pathValue).catch(() => resolve(pathValue));
}

async function parseTrustedProjects(
  source: ConfigSource,
  raw: unknown,
  homeDirectory: string,
): Promise<readonly string[]> {
  if (raw === undefined) return DEFAULT_TRIGGER_SETTINGS.trustedProjects;
  if (!Array.isArray(raw)) failShape(source, "triggers.trustedProjects", "array", raw);

  const normalizedHome = normalizePathForCompare(homeDirectory);
  const canonicalHome = normalizePathForCompare(await canonicalPathOrResolved(homeDirectory));
  const seen = new Set<string>();
  const result: string[] = [];

  for (let index = 0; index < raw.length; index += 1) {
    const entry: unknown = raw[index];
    const subject = `triggers.trustedProjects[${index}]`;
    if (typeof entry !== "string") {
      failShape(source, subject, "string", entry);
    }
    if (
      entry.length === 0 ||
      entry.trim() !== entry ||
      CONTROL_CHAR_REGEX.test(entry) ||
      !isAbsolute(entry)
    ) {
      invalid({
        kind: "setting",
        source,
        subject,
        reason: "format",
        rule: { kind: "trusted-project-root" },
      });
    }
    const resolved = resolve(entry);
    // eslint-disable-next-line no-await-in-loop -- bounded user allowlist; resolves symlink aliases to / or $HOME
    const canonical = await canonicalPathOrResolved(resolved);
    const isFsRoot = parse(resolved).root === resolved || parse(canonical).root === canonical;
    const isHome =
      normalizePathForCompare(resolved) === normalizedHome ||
      normalizePathForCompare(canonical) === canonicalHome ||
      normalizePathForCompare(canonical) === normalizedHome;
    if (isFsRoot || isHome) {
      invalid({
        kind: "setting",
        source,
        subject,
        reason: "range",
        rule: { kind: "trusted-project-root" },
      });
    }
    const key = normalizePathForCompare(canonical);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(resolved);
    }
  }

  return Object.freeze(result);
}

function parseBudgetNumber(
  source: ConfigSource,
  subject: string,
  value: unknown,
  fallback: number,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    const receivedType = configValueType(value);
    invalid({
      kind: "setting",
      source,
      subject,
      reason: "type",
      rule: { kind: "integer", minimum: 1, maximum: MAX_TRIGGER_BUDGET_CHARS },
      ...(receivedType === undefined ? {} : { receivedType }),
    });
  }
  if (value < 1 || value > MAX_TRIGGER_BUDGET_CHARS) {
    invalid({
      kind: "setting",
      source,
      subject,
      reason: "range",
      rule: { kind: "integer", minimum: 1, maximum: MAX_TRIGGER_BUDGET_CHARS },
      receivedType: "number",
      receivedScalar: value,
    });
  }
  return value;
}

function parseBudget(source: ConfigSource, raw: unknown): TriggerBudgetSettings {
  if (raw === undefined) return DEFAULT_TRIGGER_BUDGET;
  if (!isRecord(raw)) failShape(source, "triggers.budget", "object", raw);
  rejectUnknownKeys(source, "triggers.budget", raw, BUDGET_KEYS);

  return Object.freeze({
    maxCharsPerPractice: parseBudgetNumber(
      source,
      "triggers.budget.maxCharsPerPractice",
      raw.maxCharsPerPractice,
      DEFAULT_TRIGGER_BUDGET.maxCharsPerPractice,
    ),
    maxCharsPerEvaluation: parseBudgetNumber(
      source,
      "triggers.budget.maxCharsPerEvaluation",
      raw.maxCharsPerEvaluation,
      DEFAULT_TRIGGER_BUDGET.maxCharsPerEvaluation,
    ),
    maxCharsPerPhase: parseBudgetNumber(
      source,
      "triggers.budget.maxCharsPerPhase",
      raw.maxCharsPerPhase,
      DEFAULT_TRIGGER_BUDGET.maxCharsPerPhase,
    ),
  });
}

/** Reads and validates only the user-level `triggers` section; defaults completely off. */
export async function loadTriggerSettings(
  options: LoadConfigOptions = {},
  readConfig?: ConfigReader,
): Promise<TriggerPolicySettings> {
  const document = await (readConfig === undefined ? loadConfig(options) : readConfig());
  const raw = document.triggers;
  if (raw === undefined) return DEFAULT_TRIGGER_SETTINGS;

  const source = configSource(options);
  if (!isRecord(raw)) failShape(source, "triggers", "object", raw);
  rejectUnknownKeys(source, "triggers", raw, TOP_LEVEL_KEYS);

  const mode = raw.mode === undefined ? "off" : parseBaseMode(source, "triggers.mode", raw.mode);
  const events = parseEvents(source, raw.events);
  const paths =
    raw.paths === undefined ? undefined : parseBaseMode(source, "triggers.paths", raw.paths);
  const packs = parseModeMap(source, "triggers.packs", raw.packs, PACK_NAME_REGEX);
  const practices = parseModeMap(source, "triggers.practices", raw.practices, ID_REGEX);
  const trustedProjects = await parseTrustedProjects(
    source,
    raw.trustedProjects,
    options.homeDirectory ?? homedir(),
  );
  const budget = parseBudget(source, raw.budget);

  return Object.freeze({
    mode,
    events,
    ...(paths === undefined ? {} : { paths }),
    packs,
    practices,
    trustedProjects,
    budget,
  });
}

/**
 * Exact short-circuit predicate before touching LocalStore or ProjectContext.
 * Returns `false` for empty signals or when no tier (global, signal type, pack, practice) can fire.
 */
export function isTriggerPolicyActiveForSignal(
  policy: TriggerPolicySettings,
  signal: TriggerPolicySignal,
): boolean {
  const hasEvent = signal.event !== undefined;
  const hasPaths = signal.filePaths !== undefined && signal.filePaths.some((p) => p.length > 0);
  if (!hasEvent && !hasPaths) return false;

  if (policy.mode !== "off") return true;

  for (const mode of Object.values(policy.packs)) {
    if (mode !== "off") return true;
  }
  for (const mode of Object.values(policy.practices)) {
    if (mode !== "off") return true;
  }

  if (hasEvent) {
    if (signal.event === "before_delivery") {
      if (policy.events.before_delivery !== undefined && policy.events.before_delivery !== "off") {
        return true;
      }
    } else {
      const eventMode = policy.events[signal.event!];
      if (eventMode !== undefined && eventMode !== "off") return true;
    }
  }

  if (hasPaths && policy.paths !== undefined && policy.paths !== "off") {
    return true;
  }

  return false;
}
