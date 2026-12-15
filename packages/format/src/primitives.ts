/**
 * Zero-dependency format primitives shared across CLI, Engine, and Backend hot
 * paths without pulling in Zod, YAML, or Prettier.
 */

/**
 * Practice / Decision / anti-pattern id: dotted name, at least two segments,
 * each segment `[a-z0-9]+(-[a-z0-9]+)*`. Matches `react.api.layered-design`;
 * rejects `React.x`, `react..api`, and a single segment like `react`.
 */
export const ID_REGEX = /^[a-z0-9]+(-[a-z0-9]+)*(\.[a-z0-9]+(-[a-z0-9]+)*)+$/;

/** Pack name: kebab-case, single segment allowed (`react-fullstack`). */
export const PACK_NAME_REGEX = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** Newly admitted Pack names must also be usable as a directory on Windows. */
export function isPortablePackName(name: string): boolean {
  return PACK_NAME_REGEX.test(name) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(name);
}

/** Semver (zod has no built-in helper): x.y.z with optional prerelease/build. */
export const SEMVER_REGEX =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

/** Ordered Practice severities for `lore check` and JSON output schemas. */
export const SEVERITIES = ["info", "warn", "critical"] as const;

export type Severity = (typeof SEVERITIES)[number];

/** Pack-root directories that may contain on-demand resources. */
export const PACK_RESOURCE_ROOTS = ["references", "assets", "scripts"] as const;

export type PackResourceRoot = (typeof PACK_RESOURCE_ROOTS)[number];

/** Supported host-independent deterministic trigger event checkpoints. */
export const TRIGGER_EVENTS = ["before_delivery", "before_commit", "before_push"] as const;

export type TriggerEvent = (typeof TRIGGER_EVENTS)[number];

/** Optional Pack-author delivery preference when a deterministic trigger matches (user config overrides). */
export const TRIGGER_DELIVERY_MODES = ["hint", "inject"] as const;

export type TriggerDeliveryMode = (typeof TRIGGER_DELIVERY_MODES)[number];
