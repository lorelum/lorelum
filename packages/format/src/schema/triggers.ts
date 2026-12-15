import { z } from "zod";

import {
  TRIGGER_DELIVERY_MODES,
  TRIGGER_EVENTS,
  type TriggerDeliveryMode,
  type TriggerEvent,
} from "../primitives";

export { TRIGGER_DELIVERY_MODES, TRIGGER_EVENTS, type TriggerDeliveryMode, type TriggerEvent };

export const TriggerEventEnum = z.enum(TRIGGER_EVENTS);
export const TriggerDeliveryModeEnum = z.enum(TRIGGER_DELIVERY_MODES);

export const MAX_TRIGGER_PATH_LENGTH = 256;
export const MAX_TRIGGER_PATHS_PER_PRACTICE = 20;

// eslint-disable-next-line no-control-regex -- reject NUL and ASCII control characters in glob patterns
const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/;
const WINDOWS_DRIVE_PREFIX_REGEX = /^[A-Za-z]:/;

/**
 * Validates one relative POSIX glob pattern used in `triggers.paths`.
 * Rejects empty strings, control chars, backslashes, absolute paths, drive prefixes,
 * empty path segments, `.`, and `..` traversal segments.
 */
export function isSafeTriggerPathGlob(pattern: string): boolean {
  if (pattern.length === 0 || pattern.length > MAX_TRIGGER_PATH_LENGTH) return false;
  if (pattern.trim().length === 0) return false;
  if (CONTROL_CHAR_REGEX.test(pattern)) return false;
  if (pattern.includes("\\")) return false;
  if (pattern.startsWith("/")) return false;
  if (WINDOWS_DRIVE_PREFIX_REGEX.test(pattern)) return false;

  const segments = pattern.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") return false;
  }
  return true;
}

export const TriggerPathGlobSchema = z
  .string()
  .min(1, "trigger path glob must not be empty")
  .max(
    MAX_TRIGGER_PATH_LENGTH,
    `trigger path glob must be at most ${MAX_TRIGGER_PATH_LENGTH} characters`,
  )
  .refine(
    isSafeTriggerPathGlob,
    "trigger path must be a safe relative POSIX glob without leading '/', backslashes, drive prefixes, or '.'/'..' segments",
  );

/**
 * Optional deterministic trigger eligibility declared in Practice frontmatter.
 * Empty objects/arrays are accepted and normalize to no effective triggers.
 */
export const PracticeTriggersSchema = z
  .object({
    events: z.array(TriggerEventEnum).optional(),
    paths: z
      .array(TriggerPathGlobSchema)
      .max(
        MAX_TRIGGER_PATHS_PER_PRACTICE,
        `triggers.paths may declare at most ${MAX_TRIGGER_PATHS_PER_PRACTICE} patterns`,
      )
      .optional(),
    delivery: TriggerDeliveryModeEnum.optional(),
  })
  .strict();

export type PracticeTriggers = z.infer<typeof PracticeTriggersSchema>;

export interface NormalizedPracticeTriggers {
  readonly delivery?: TriggerDeliveryMode;
  readonly events?: readonly TriggerEvent[];
  readonly paths?: readonly string[];
}

function uniquePreservingOrder<T>(values: readonly T[] | undefined): readonly T[] | undefined {
  if (values === undefined || values.length === 0) return undefined;
  const seen = new Set<T>();
  const result: T[] = [];
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value);
      result.push(value);
    }
  }
  return result.length > 0 ? result : undefined;
}

/**
 * Canonicalize optional `triggers` by deduplicating entries while preserving author order
 * and collapsing empty objects/arrays to `undefined`.
 */
export function normalizePracticeTriggers(
  triggers: PracticeTriggers | NormalizedPracticeTriggers | undefined,
): NormalizedPracticeTriggers | undefined {
  if (triggers === undefined) return undefined;
  const events = uniquePreservingOrder(triggers.events);
  const paths = uniquePreservingOrder(triggers.paths);
  if (events === undefined && paths === undefined) return undefined;
  return {
    ...(triggers.delivery === undefined ? {} : { delivery: triggers.delivery }),
    ...(events === undefined ? {} : { events }),
    ...(paths === undefined ? {} : { paths }),
  };
}
