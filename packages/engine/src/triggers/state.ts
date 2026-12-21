import type { DeliveryReviewScope } from "@lorelum/config";
import type { SessionHintSnapshot } from "../sessions";

/** Explicit Axis A: read working-set state for a specific `(practiceId, contentDigest)`. */
export type PracticeReadState = "unread" | "active-read" | "dropped";

/** Explicit Axis B: current context-phase auto-trigger state for `(practiceId, contentDigest)`. */
export type PracticePhaseTriggerState = "fresh" | "delivered";

/** Explicit Axis C: session audit availability state controlling gate fail-open and inject safety. */
export type SessionAuditState = "absent" | "ready" | "unreadable" | "write-failed";

export type EffectiveDeliveryMode = "hint" | "inject" | "gate";

export type TriggerSkipReason =
  | "untrusted-project"
  | "policy-off"
  | "not-read-in-session"
  | "already-read"
  | "hint-dropped"
  | "already-triggered"
  | "turn-retry";

export type TriggerDowngradeReason =
  | "paths-no-gate"
  | "delivery-no-inject"
  | "budget"
  | "snapshot-changed"
  | "audit-unreadable"
  | "gate-fail-open";

export function phaseTriggerKey(practiceId: string, contentDigest: string): string {
  return `${practiceId}\0${contentDigest}`;
}

/** Derive explicit read working-set state by matching exact `(practiceId, contentDigest)`. */
export function derivePracticeReadState(
  practiceId: string,
  contentDigest: string,
  snapshot: SessionHintSnapshot,
): PracticeReadState {
  if (snapshot.activeReadDigests.get(practiceId) === contentDigest) {
    return "active-read";
  }
  if (snapshot.droppedIds.has(practiceId)) {
    return "dropped";
  }
  return "unread";
}

/** Derive explicit current-phase trigger state from post-reset delivered keys. */
export function derivePhaseTriggerState(
  practiceId: string,
  contentDigest: string,
  deliveredKeys: ReadonlySet<string>,
): PracticePhaseTriggerState {
  return deliveredKeys.has(phaseTriggerKey(practiceId, contentDigest)) ? "delivered" : "fresh";
}

export interface SessionEligibilityInput {
  readonly isBeforeDelivery: boolean;
  readonly deliveryScope: DeliveryReviewScope;
  readonly isTurnRetry: boolean;
  readonly readState: PracticeReadState;
  readonly phaseState: PracticePhaseTriggerState;
  readonly mode: EffectiveDeliveryMode;
}

export type SessionEligibilityDecision =
  | { readonly eligible: true }
  | { readonly eligible: false; readonly reason: TriggerSkipReason };

/**
 * Deterministic eligibility transition table over explicit `(readState, phaseState)`.
 * Order is normative:
 * 1. `before_delivery` turn retry -> `turn-retry`
 * 2. `before_delivery` with `read-only` scope requires `active-read` (precedes `gate`)
 * 3. Non-`before_delivery` skips `active-read` and non-`gate` `dropped`
 * 4. `before_delivery` with `all` scope skips non-`gate` `dropped`
 * 5. Any already-delivered `(practiceId, contentDigest)` in current phase -> `already-triggered`
 */
export function evaluateSessionEligibility(
  input: SessionEligibilityInput,
): SessionEligibilityDecision {
  if (input.isBeforeDelivery && input.isTurnRetry) {
    return { eligible: false, reason: "turn-retry" };
  }

  if (input.isBeforeDelivery) {
    if (input.deliveryScope === "read-only" && input.readState !== "active-read") {
      return { eligible: false, reason: "not-read-in-session" };
    }
    if (input.deliveryScope === "all" && input.readState === "dropped" && input.mode !== "gate") {
      return { eligible: false, reason: "hint-dropped" };
    }
  } else {
    if (input.readState === "active-read") {
      return { eligible: false, reason: "already-read" };
    }
    if (input.readState === "dropped" && input.mode !== "gate") {
      return { eligible: false, reason: "hint-dropped" };
    }
  }

  if (input.phaseState === "delivered") {
    return { eligible: false, reason: "already-triggered" };
  }

  return { eligible: true };
}

export interface AuditStateModeTransition {
  readonly effectiveMode: EffectiveDeliveryMode;
  readonly downgradedFrom?: EffectiveDeliveryMode;
  readonly downgradedReason?: TriggerDowngradeReason;
}

/**
 * Apply explicit `SessionAuditState` fail-open and readability transitions to a resolved mode.
 */
export function applyAuditStateToMode(
  mode: EffectiveDeliveryMode,
  auditState: SessionAuditState,
): AuditStateModeTransition {
  if (mode === "gate" && auditState !== "ready") {
    return {
      effectiveMode: "hint",
      downgradedFrom: "gate",
      downgradedReason: "gate-fail-open",
    };
  }
  if (mode === "inject" && auditState === "unreadable") {
    return {
      effectiveMode: "hint",
      downgradedFrom: "inject",
      downgradedReason: "audit-unreadable",
    };
  }
  return { effectiveMode: mode };
}

/** Explicit `SessionAuditState` x `recordAudit` -> `{ wouldGate, shouldGate }` transition. */
export function resolveGateFlags(
  hasDeliveredGate: boolean,
  auditState: SessionAuditState,
  recordAudit: boolean,
): { readonly wouldGate: boolean; readonly shouldGate: boolean } {
  if (!hasDeliveredGate || auditState !== "ready") {
    return { wouldGate: false, shouldGate: false };
  }
  return {
    wouldGate: true,
    shouldGate: recordAudit,
  };
}
