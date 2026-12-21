import type { DeliveryReviewScope, TriggerEventMode, TriggerPolicySettings } from "@lorelum/config";
import type { TriggerEvent } from "@lorelum/format/primitives";

import type { TriggeredPracticeMatch } from "./query";
import type { EffectiveDeliveryMode, TriggerDowngradeReason } from "./state";

export type CandidatePolicyResolution =
  | {
      readonly active: false;
      readonly isBeforeDelivery: boolean;
      readonly deliveryScope: DeliveryReviewScope;
      readonly resolvedByPack?: string;
    }
  | {
      readonly active: true;
      readonly isBeforeDelivery: boolean;
      readonly deliveryScope: DeliveryReviewScope;
      readonly requestedMode: EffectiveDeliveryMode;
      readonly effectiveMode: EffectiveDeliveryMode;
      readonly downgradedFrom?: EffectiveDeliveryMode;
      readonly downgradedReason?: TriggerDowngradeReason;
      readonly resolvedByPack?: string;
    };

const PACK_MODE_PRIORITY: Readonly<Record<Exclude<TriggerEventMode, "off">, number>> = {
  auto: 1,
  hint: 2,
  inject: 3,
  gate: 4,
};

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function ownModeOverride(
  map: Readonly<Record<string, TriggerEventMode>>,
  key: string,
): TriggerEventMode | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

/**
 * Deterministic multi-Pack override resolution across all enabled Store Packs for a Practice:
 * - Uses `Object.hasOwn` so valid Pack names like `constructor` never read `Object.prototype`.
 * - If any enabled Pack has an explicit non-"off" override, select the highest-priority one
 *   (`gate > inject > hint > auto`, breaking ties by lexicographically first Pack name).
 * - Else if at least one enabled Pack has an explicit `"off"` override, resolve `"off"`.
 * - Else fall through to tier 3.
 */
function resolvePackTierOverride(
  packNames: readonly string[],
  packOverrides: Readonly<Record<string, TriggerEventMode>>,
): { readonly mode: TriggerEventMode; readonly packName: string } | undefined {
  const sorted = [...packNames].sort(compareCodeUnits);
  let bestNonOff:
    | { readonly mode: Exclude<TriggerEventMode, "off">; readonly packName: string }
    | undefined;
  let explicitOffPack: string | undefined;

  for (const name of sorted) {
    const override = ownModeOverride(packOverrides, name);
    if (override === undefined) continue;
    if (override === "off") {
      explicitOffPack ??= name;
      continue;
    }
    if (
      bestNonOff === undefined ||
      PACK_MODE_PRIORITY[override] > PACK_MODE_PRIORITY[bestNonOff.mode]
    ) {
      bestNonOff = { mode: override, packName: name };
    }
  }

  if (bestNonOff !== undefined) return bestNonOff;
  if (explicitOffPack !== undefined) return { mode: "off", packName: explicitOffPack };
  return undefined;
}

/**
 * Resolve 4-tier trigger policy for a single matched candidate:
 * - Tier 1: `practices[id]`
 * - Tier 2: `packs[packName]` (multi-Pack deterministic resolution for Store candidates)
 * - Tier 3: Signal type tier (`events[event]` for event-declared candidates; `paths` for path-only candidates)
 * - Tier 4: Global `mode`
 *
 * `before_delivery` delivery eligibility & `delivery-no-inject` restrictions follow `signalEvent`
 * (even for path-only candidates matched at a delivery checkpoint), while tier-3 selection and
 * `gate` eligibility follow the candidate's declared triggers.
 */
export function resolveCandidatePolicy(
  candidate: TriggeredPracticeMatch,
  policy: TriggerPolicySettings,
  signalEvent?: TriggerEvent,
): CandidatePolicyResolution {
  const hasDeclaredEvents =
    candidate.triggers.events !== undefined && candidate.triggers.events.length > 0;
  const isBeforeDelivery =
    signalEvent === "before_delivery" ||
    (hasDeclaredEvents && candidate.matchedEvent === "before_delivery");
  const gateAllowed = hasDeclaredEvents;

  const deliveryConfig = policy.events.before_delivery;
  const deliveryScope: DeliveryReviewScope =
    deliveryConfig !== undefined && deliveryConfig !== "off" ? deliveryConfig.scope : "read-only";

  let rawMode: TriggerEventMode | undefined = ownModeOverride(
    policy.practices,
    candidate.practiceId,
  );
  let resolvedByPack: string | undefined;

  if (rawMode === undefined) {
    const packTier = resolvePackTierOverride(candidate.packNames, policy.packs);
    if (packTier !== undefined) {
      rawMode = packTier.mode;
      resolvedByPack = packTier.packName;
    }
  }

  if (rawMode === undefined) {
    if (hasDeclaredEvents && candidate.matchedEvent !== undefined) {
      const eventKey = candidate.matchedEvent;
      if (eventKey === "before_delivery") {
        if (deliveryConfig === "off") {
          rawMode = "off";
        } else if (deliveryConfig !== undefined) {
          rawMode = deliveryConfig.mode;
        }
      } else {
        rawMode = policy.events[eventKey];
      }
    } else {
      rawMode = policy.paths;
    }
  }

  const finalRawMode: TriggerEventMode = rawMode ?? policy.mode;
  if (finalRawMode === "off") {
    return {
      active: false,
      isBeforeDelivery,
      deliveryScope,
      ...(resolvedByPack === undefined ? {} : { resolvedByPack }),
    };
  }

  const requestedMode: EffectiveDeliveryMode =
    finalRawMode === "auto" ? (candidate.triggers.delivery ?? "hint") : finalRawMode;

  if (!gateAllowed && requestedMode === "gate") {
    return {
      active: true,
      isBeforeDelivery,
      deliveryScope,
      requestedMode,
      effectiveMode: "hint",
      downgradedFrom: "gate",
      downgradedReason: "paths-no-gate",
      ...(resolvedByPack === undefined ? {} : { resolvedByPack }),
    };
  }

  if (isBeforeDelivery && requestedMode === "inject") {
    return {
      active: true,
      isBeforeDelivery,
      deliveryScope,
      requestedMode,
      effectiveMode: "hint",
      downgradedFrom: "inject",
      downgradedReason: "delivery-no-inject",
      ...(resolvedByPack === undefined ? {} : { resolvedByPack }),
    };
  }

  return {
    active: true,
    isBeforeDelivery,
    deliveryScope,
    requestedMode,
    effectiveMode: requestedMode,
    ...(resolvedByPack === undefined ? {} : { resolvedByPack }),
  };
}
