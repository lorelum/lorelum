import { isTriggerPolicyActiveForSignal, type TriggerPolicySettings } from "@lorelum/config";
import type { TriggerEvent } from "@lorelum/format/primitives";
import { noopEmitter, type LogEmitter } from "@lorelum/log";

import {
  StoreSnapshotChangedError,
  type LocalStore,
  type StorageRoot,
  type StoreSnapshotIdentity,
} from "../local-store";
import {
  defaultSessionsDirectory,
  loadSessionHintSnapshot,
  type SessionHintSnapshot,
  type SessionRef,
} from "../sessions";
import {
  appendPrivateTriggerJsonlLines,
  ensureTriggerSessionDirectory,
  readTriggerAuditPhaseSnapshot,
  readTriggerAuditPhaseSnapshotFromDirectory,
  withSessionTriggerLock,
  type SessionTriggerLockOptions,
  type TriggerAuditPhaseSnapshot,
  type TriggerAuditRecord,
} from "./audit";
import { resolveCandidatePolicy } from "./policy";
import {
  queryDeterministicTriggersForEvaluation,
  type TriggerPracticeOrigin,
  type TriggeredPracticeMatch,
} from "./query";
import {
  applyAuditStateToMode,
  derivePhaseTriggerState,
  derivePracticeReadState,
  evaluateSessionEligibility,
  resolveGateFlags,
  type EffectiveDeliveryMode,
  type SessionAuditState,
  type TriggerDowngradeReason,
  type TriggerSkipReason,
} from "./state";
import { createProjectTrustResolver } from "./trust";

export interface TriggerEvaluationSignal {
  readonly event?: TriggerEvent;
  readonly filePaths?: readonly string[];
  /** Explicit turn-retry indicator for `before_delivery` Stop hooks. */
  readonly isTurnRetry?: boolean;
}

export interface EvaluateDeterministicTriggersOptions {
  readonly policy: TriggerPolicySettings;
  readonly signal: TriggerEvaluationSignal;
  readonly store: Pick<
    LocalStore,
    "readTriggeredPracticesSnapshot" | "readEffectivePracticesAtSnapshot"
  >;
  readonly storageRoot: StorageRoot;
  readonly workspaceRoot?: string;
  readonly projectRoot?: string;
  readonly noProject?: boolean;
  readonly session?: SessionRef;
  readonly sessionsDirectory?: string;
  /** True for live Hook execution (writes `auto-triggers.jsonl` under lock); false for `explain`. */
  readonly recordAudit?: boolean;
  /** True for `lore trigger explain` to surface untrusted project candidates as skipped items. */
  readonly includeUntrustedDiagnostics?: boolean;
  readonly lockOptions?: SessionTriggerLockOptions;
  readonly logEmitter?: LogEmitter;
}

export interface DeliveredTriggerItem {
  readonly practiceId: string;
  readonly contentDigest: string;
  readonly title: string;
  readonly appliesWhen: string;
  readonly severity: string;
  readonly packName: string;
  readonly resolvedByPack?: string;
  readonly origin: TriggerPracticeOrigin;
  readonly layerDepth?: number;
  readonly matchedEvent?: TriggerEvent;
  readonly matchedPaths?: readonly string[];
  readonly requestedMode: EffectiveDeliveryMode;
  readonly effectiveMode: EffectiveDeliveryMode;
  readonly downgradedFrom?: EffectiveDeliveryMode;
  readonly downgradedReason?: TriggerDowngradeReason;
  readonly body?: string;
  readonly charsInjected: number;
  readonly storeReadRequiresNoProject?: boolean;
}

export interface SkippedTriggerItem {
  readonly practiceId: string;
  readonly contentDigest: string;
  readonly title: string;
  readonly packName: string;
  readonly origin: TriggerPracticeOrigin;
  readonly layerDepth?: number;
  readonly matchedEvent?: TriggerEvent;
  readonly matchedPaths?: readonly string[];
  readonly reason: TriggerSkipReason;
}

export interface TriggerBudgetSummary {
  readonly evaluationInjectedChars: number;
  readonly maxCharsPerEvaluation: number;
  readonly phaseInjectedCharsBefore: number;
  readonly phaseInjectedCharsAfter: number;
  readonly maxCharsPerPhase: number;
  readonly maxCharsPerPractice: number;
}

export interface TriggerEvaluationResult {
  readonly shortCircuited: boolean;
  readonly delivered: readonly DeliveredTriggerItem[];
  readonly skipped: readonly SkippedTriggerItem[];
  readonly budget: TriggerBudgetSummary;
  readonly auditState: SessionAuditState;
  readonly wouldGate: boolean;
  readonly shouldGate: boolean;
  /** In-memory normalized workspace root used by CLI `explain` to relativize signal paths. */
  readonly resolvedWorkspaceRoot?: string;
}

interface PolicyEvaluatedCandidate {
  readonly match: TriggeredPracticeMatch;
  readonly isBeforeDelivery: boolean;
  readonly deliveryScope: "read-only" | "all";
  readonly requestedMode: EffectiveDeliveryMode;
  readonly effectiveMode: EffectiveDeliveryMode;
  readonly downgradedFrom?: EffectiveDeliveryMode;
  readonly downgradedReason?: TriggerDowngradeReason;
  readonly resolvedByPack?: string;
}

const EMPTY_HINT_SNAPSHOT: SessionHintSnapshot = {
  activeReadDigests: new Map(),
  droppedIds: new Set(),
};

const EMPTY_AUDIT_PHASE: TriggerAuditPhaseSnapshot = {
  auditState: "ready",
  deliveredKeys: new Set(),
  phaseInjectedChars: 0,
};

function emptyResult(
  policy: TriggerPolicySettings,
  auditState: SessionAuditState,
  shortCircuited: boolean,
): TriggerEvaluationResult {
  return {
    shortCircuited,
    delivered: [],
    skipped: [],
    budget: {
      evaluationInjectedChars: 0,
      maxCharsPerEvaluation: policy.budget.maxCharsPerEvaluation,
      phaseInjectedCharsBefore: 0,
      phaseInjectedCharsAfter: 0,
      maxCharsPerPhase: policy.budget.maxCharsPerPhase,
      maxCharsPerPractice: policy.budget.maxCharsPerPractice,
    },
    auditState,
    wouldGate: false,
    shouldGate: false,
  };
}

function toSkippedItem(
  match: TriggeredPracticeMatch,
  reason: TriggerSkipReason,
): SkippedTriggerItem {
  return {
    practiceId: match.practiceId,
    contentDigest: match.contentDigest,
    title: match.title,
    packName: match.packName,
    origin: match.origin,
    ...(match.layerDepth === undefined ? {} : { layerDepth: match.layerDepth }),
    ...(match.matchedEvent === undefined ? {} : { matchedEvent: match.matchedEvent }),
    ...(match.matchedPaths === undefined ? {} : { matchedPaths: match.matchedPaths }),
    reason,
  };
}

function finalizeCandidateDecisions(args: {
  readonly policyCandidates: readonly PolicyEvaluatedCandidate[];
  readonly baseSkipped: readonly SkippedTriggerItem[];
  readonly hintSnapshot: SessionHintSnapshot;
  readonly deliveredKeys: ReadonlySet<string>;
  readonly phaseInjectedCharsBefore: number;
  readonly auditState: SessionAuditState;
  readonly recordAudit: boolean;
  readonly isTurnRetry: boolean;
  readonly bodiesById: ReadonlyMap<string, string>;
  readonly snapshotChangedIds: ReadonlySet<string>;
  readonly policy: TriggerPolicySettings;
  readonly resolvedWorkspaceRoot?: string;
}): TriggerEvaluationResult {
  const skipped: SkippedTriggerItem[] = [...args.baseSkipped];
  const delivered: DeliveredTriggerItem[] = [];
  let evaluationInjectedChars = 0;
  let phaseInjectedCharsAfter = args.phaseInjectedCharsBefore;

  for (const candidate of args.policyCandidates) {
    const readState = derivePracticeReadState(
      candidate.match.practiceId,
      candidate.match.contentDigest,
      args.hintSnapshot,
    );
    const phaseState = derivePhaseTriggerState(
      candidate.match.practiceId,
      candidate.match.contentDigest,
      args.deliveredKeys,
    );
    const eligibility = evaluateSessionEligibility({
      isBeforeDelivery: candidate.isBeforeDelivery,
      deliveryScope: candidate.deliveryScope,
      isTurnRetry: args.isTurnRetry,
      readState,
      phaseState,
      mode: candidate.effectiveMode,
    });
    if (!eligibility.eligible) {
      skipped.push(toSkippedItem(candidate.match, eligibility.reason));
      continue;
    }

    let effectiveMode = candidate.effectiveMode;
    let downgradedFrom = candidate.downgradedFrom;
    let downgradedReason = candidate.downgradedReason;

    const auditTransition = applyAuditStateToMode(effectiveMode, args.auditState);
    if (auditTransition.downgradedReason !== undefined) {
      effectiveMode = auditTransition.effectiveMode;
      downgradedFrom = auditTransition.downgradedFrom;
      downgradedReason = auditTransition.downgradedReason;
    }

    let body: string | undefined;
    let charsInjected = 0;

    if (effectiveMode === "inject") {
      if (args.snapshotChangedIds.has(candidate.match.practiceId)) {
        effectiveMode = "hint";
        downgradedFrom = "inject";
        downgradedReason = "snapshot-changed";
      } else {
        const loadedBody = args.bodiesById.get(candidate.match.practiceId);
        if (loadedBody === undefined) {
          effectiveMode = "hint";
          downgradedFrom = "inject";
          downgradedReason = "snapshot-changed";
        } else {
          const bodyChars = loadedBody.length;
          const withinPractice = bodyChars <= args.policy.budget.maxCharsPerPractice;
          const withinEvaluation =
            evaluationInjectedChars + bodyChars <= args.policy.budget.maxCharsPerEvaluation;
          const withinPhase =
            phaseInjectedCharsAfter + bodyChars <= args.policy.budget.maxCharsPerPhase;
          if (withinPractice && withinEvaluation && withinPhase) {
            body = loadedBody;
            charsInjected = bodyChars;
            evaluationInjectedChars += bodyChars;
            phaseInjectedCharsAfter += bodyChars;
          } else {
            effectiveMode = "hint";
            downgradedFrom = "inject";
            downgradedReason = "budget";
          }
        }
      }
    }

    delivered.push({
      practiceId: candidate.match.practiceId,
      contentDigest: candidate.match.contentDigest,
      title: candidate.match.title,
      appliesWhen: candidate.match.appliesWhen,
      severity: candidate.match.severity,
      packName: candidate.match.packName,
      ...(candidate.resolvedByPack === undefined
        ? {}
        : { resolvedByPack: candidate.resolvedByPack }),
      origin: candidate.match.origin,
      ...(candidate.match.layerDepth === undefined
        ? {}
        : { layerDepth: candidate.match.layerDepth }),
      ...(candidate.match.matchedEvent === undefined
        ? {}
        : { matchedEvent: candidate.match.matchedEvent }),
      ...(candidate.match.matchedPaths === undefined
        ? {}
        : { matchedPaths: candidate.match.matchedPaths }),
      requestedMode: candidate.requestedMode,
      effectiveMode,
      ...(downgradedFrom === undefined ? {} : { downgradedFrom }),
      ...(downgradedReason === undefined ? {} : { downgradedReason }),
      ...(body === undefined ? {} : { body }),
      charsInjected,
      ...(candidate.match.storeReadRequiresNoProject === true
        ? { storeReadRequiresNoProject: true }
        : {}),
    });
  }

  const hasDeliveredGate = delivered.some((item) => item.effectiveMode === "gate");
  const { wouldGate, shouldGate } = resolveGateFlags(
    hasDeliveredGate,
    args.auditState,
    args.recordAudit,
  );

  return {
    shortCircuited: false,
    delivered,
    skipped,
    budget: {
      evaluationInjectedChars,
      maxCharsPerEvaluation: args.policy.budget.maxCharsPerEvaluation,
      phaseInjectedCharsBefore: args.phaseInjectedCharsBefore,
      phaseInjectedCharsAfter,
      maxCharsPerPhase: args.policy.budget.maxCharsPerPhase,
      maxCharsPerPractice: args.policy.budget.maxCharsPerPractice,
    },
    auditState: args.auditState,
    wouldGate,
    shouldGate,
    ...(args.resolvedWorkspaceRoot === undefined
      ? {}
      : { resolvedWorkspaceRoot: args.resolvedWorkspaceRoot }),
  };
}

function buildAuditRecords(
  delivered: readonly DeliveredTriggerItem[],
  session: SessionRef,
): readonly string[] {
  const at = new Date().toISOString();
  return delivered.map((item) => {
    const record: TriggerAuditRecord = {
      schemaVersion: 1,
      type: "trigger",
      at,
      hostKey: session.hostKey,
      sessionId: session.sessionId,
      practiceId: item.practiceId,
      contentDigest: item.contentDigest,
      packName: item.packName,
      origin: item.origin,
      ...(item.matchedEvent === undefined ? {} : { event: item.matchedEvent }),
      ...(item.matchedPaths === undefined ? {} : { matchedPaths: item.matchedPaths }),
      requestedMode: item.requestedMode,
      effectiveMode: item.effectiveMode,
      ...(item.downgradedReason === undefined ? {} : { downgradedReason: item.downgradedReason }),
      charsInjected: item.charsInjected,
    };
    return JSON.stringify(record);
  });
}

async function loadSessionReadAndAuditState(
  sessionsDirectory: string,
  session: SessionRef | undefined,
): Promise<{
  readonly hintSnapshot: SessionHintSnapshot;
  readonly auditPhase: TriggerAuditPhaseSnapshot;
  readonly auditState: SessionAuditState;
}> {
  if (session === undefined) {
    return {
      hintSnapshot: EMPTY_HINT_SNAPSHOT,
      auditPhase: EMPTY_AUDIT_PHASE,
      auditState: "absent",
    };
  }

  let hintSnapshot = EMPTY_HINT_SNAPSHOT;
  let hintReadFailed = false;
  try {
    hintSnapshot = await loadSessionHintSnapshot(sessionsDirectory, session);
  } catch {
    hintReadFailed = true;
  }

  const auditPhase = await readTriggerAuditPhaseSnapshot(sessionsDirectory, session);
  const auditState: SessionAuditState =
    hintReadFailed || auditPhase.auditState === "unreadable" ? "unreadable" : "ready";

  return {
    hintSnapshot,
    auditPhase,
    auditState,
  };
}

/**
 * Pure offline policy evaluator for deterministic triggers.
 * Never starts the Backend; short-circuits zero-I/O on default-off policy or empty signal;
 * uses explicit state axes, snapshot-consistent Store body reads, and a bounded per-session
 * write lock only when `recordAudit: true` commits delivered records.
 */
export async function evaluateDeterministicTriggers(
  options: EvaluateDeterministicTriggersOptions,
): Promise<TriggerEvaluationResult> {
  const recordAudit = options.recordAudit === true;
  const isTurnRetry = options.signal.isTurnRetry === true;

  if (!isTriggerPolicyActiveForSignal(options.policy, options.signal)) {
    return emptyResult(options.policy, options.session === undefined ? "absent" : "ready", true);
  }

  const sessionsDirectory = options.sessionsDirectory ?? defaultSessionsDirectory();
  const trustResolver = await createProjectTrustResolver(options.policy.trustedProjects);
  const initialSessionState = await loadSessionReadAndAuditState(
    sessionsDirectory,
    options.session,
  );

  let policyCandidates: PolicyEvaluatedCandidate[] = [];
  let baseSkipped: SkippedTriggerItem[] = [];
  let bodiesById = new Map<string, string>();
  let snapshotChangedIds = new Set<string>();
  let resolvedWorkspaceRoot: string | undefined;

  // Bounded single retry if LocalStore upgrades between trigger metadata read and body batch read.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop -- bounded single retry on Store snapshot change
    const queried = await queryDeterministicTriggersForEvaluation({
      store: options.store,
      storageRoot: options.storageRoot,
      ...(options.workspaceRoot === undefined ? {} : { workspaceRoot: options.workspaceRoot }),
      ...(options.projectRoot === undefined ? {} : { projectRoot: options.projectRoot }),
      ...(options.noProject === undefined ? {} : { noProject: options.noProject }),
      ...(options.signal.event === undefined ? {} : { event: options.signal.event }),
      ...(options.signal.filePaths === undefined ? {} : { filePaths: options.signal.filePaths }),
      trustResolver,
      includeUntrustedDiagnostics: options.includeUntrustedDiagnostics === true,
    });
    resolvedWorkspaceRoot = queried.resolvedWorkspaceRoot;

    policyCandidates = [];
    baseSkipped = queried.untrustedMatches.map((m) => toSkippedItem(m, "untrusted-project"));
    bodiesById = new Map(queried.projectBodiesById);
    snapshotChangedIds = new Set<string>();

    const storeInjectIds: string[] = [];
    const expectedStoreDigests = new Map<string, string>();

    for (const match of queried.matches) {
      const resolution = resolveCandidatePolicy(match, options.policy, options.signal.event);
      if (!resolution.active) {
        baseSkipped.push(toSkippedItem(match, "policy-off"));
        continue;
      }

      const candidate: PolicyEvaluatedCandidate = {
        match,
        isBeforeDelivery: resolution.isBeforeDelivery,
        deliveryScope: resolution.deliveryScope,
        requestedMode: resolution.requestedMode,
        effectiveMode: resolution.effectiveMode,
        ...(resolution.downgradedFrom === undefined
          ? {}
          : { downgradedFrom: resolution.downgradedFrom }),
        ...(resolution.downgradedReason === undefined
          ? {}
          : { downgradedReason: resolution.downgradedReason }),
        ...(resolution.resolvedByPack === undefined
          ? {}
          : { resolvedByPack: resolution.resolvedByPack }),
      };
      policyCandidates.push(candidate);

      if (match.origin === "store" && resolution.effectiveMode === "inject") {
        // Only fetch Store bodies for candidates that pass preliminary eligibility and aren't degraded by unreadable audit.
        const readState = derivePracticeReadState(
          match.practiceId,
          match.contentDigest,
          initialSessionState.hintSnapshot,
        );
        const phaseState = derivePhaseTriggerState(
          match.practiceId,
          match.contentDigest,
          initialSessionState.auditPhase.deliveredKeys,
        );
        const prelim = evaluateSessionEligibility({
          isBeforeDelivery: resolution.isBeforeDelivery,
          deliveryScope: resolution.deliveryScope,
          isTurnRetry,
          readState,
          phaseState,
          mode: resolution.effectiveMode,
        });
        if (prelim.eligible && initialSessionState.auditState !== "unreadable") {
          storeInjectIds.push(match.practiceId);
          expectedStoreDigests.set(match.practiceId, match.contentDigest);
        }
      }
    }

    if (storeInjectIds.length === 0) {
      break;
    }

    const storeSnapshot: StoreSnapshotIdentity | undefined = queried.storeSnapshot;
    if (storeSnapshot === undefined) {
      for (const id of storeInjectIds) snapshotChangedIds.add(id);
      break;
    }

    try {
      // eslint-disable-next-line no-await-in-loop -- single batched snapshot-consistent Store body read
      const effectivePractices = await options.store.readEffectivePracticesAtSnapshot(
        options.storageRoot,
        storeSnapshot,
        storeInjectIds,
      );
      for (const effective of effectivePractices) {
        if (expectedStoreDigests.get(effective.practiceId) === effective.contentDigest) {
          bodiesById.set(effective.practiceId, effective.practice.body ?? "");
        } else {
          snapshotChangedIds.add(effective.practiceId);
        }
      }
      break;
    } catch (error) {
      if (error instanceof StoreSnapshotChangedError) {
        if (attempt === 0) continue;
        for (const id of storeInjectIds) snapshotChangedIds.add(id);
        break;
      }
      throw error;
    }
  }

  const prelimResult = finalizeCandidateDecisions({
    policyCandidates,
    baseSkipped,
    hintSnapshot: initialSessionState.hintSnapshot,
    deliveredKeys: initialSessionState.auditPhase.deliveredKeys,
    phaseInjectedCharsBefore: initialSessionState.auditPhase.phaseInjectedChars,
    auditState: initialSessionState.auditState,
    recordAudit,
    isTurnRetry,
    bodiesById,
    snapshotChangedIds,
    policy: options.policy,
    ...(resolvedWorkspaceRoot === undefined ? {} : { resolvedWorkspaceRoot }),
  });

  if (
    !recordAudit ||
    prelimResult.delivered.length === 0 ||
    options.session === undefined ||
    initialSessionState.auditState !== "ready"
  ) {
    return prelimResult;
  }

  const session = options.session;
  let latestHintSnapshot = initialSessionState.hintSnapshot;
  let latestAuditPhase = initialSessionState.auditPhase;
  try {
    const sessionDirectory = await ensureTriggerSessionDirectory(sessionsDirectory, session);
    return await withSessionTriggerLock(
      sessionDirectory,
      async () => {
        // Re-read authoritative session state inside lock to serialize concurrent gate, budget, and clear/reset.
        let freshHintReadFailed = false;
        try {
          latestHintSnapshot = await loadSessionHintSnapshot(sessionsDirectory, session);
        } catch {
          freshHintReadFailed = true;
        }
        latestAuditPhase = await readTriggerAuditPhaseSnapshotFromDirectory(
          sessionDirectory,
          session,
        );
        const effectiveAuditState: SessionAuditState =
          freshHintReadFailed || latestAuditPhase.auditState === "unreadable"
            ? "unreadable"
            : "ready";
        const lockedResult = finalizeCandidateDecisions({
          policyCandidates,
          baseSkipped,
          hintSnapshot: latestHintSnapshot,
          deliveredKeys: latestAuditPhase.deliveredKeys,
          phaseInjectedCharsBefore: latestAuditPhase.phaseInjectedChars,
          auditState: effectiveAuditState,
          recordAudit: true,
          isTurnRetry,
          bodiesById,
          snapshotChangedIds,
          policy: options.policy,
          ...(resolvedWorkspaceRoot === undefined ? {} : { resolvedWorkspaceRoot }),
        });

        if (effectiveAuditState === "ready" && lockedResult.delivered.length > 0) {
          await appendPrivateTriggerJsonlLines(
            sessionDirectory,
            buildAuditRecords(lockedResult.delivered, session),
          );
        }
        return lockedResult;
      },
      options.lockOptions,
    );
  } catch (error) {
    (options.logEmitter ?? noopEmitter).emit({
      level: "warn",
      source: "engine.triggers",
      message: "Failed to persist trigger audit record; failing open for gate candidates.",
      context: { hostKey: session.hostKey },
      error,
    });
    // Preserve latest locked session state so write-failed never resurrects decisions already rejected under the lock.
    return finalizeCandidateDecisions({
      policyCandidates,
      baseSkipped,
      hintSnapshot: latestHintSnapshot,
      deliveredKeys: latestAuditPhase.deliveredKeys,
      phaseInjectedCharsBefore: latestAuditPhase.phaseInjectedChars,
      auditState: "write-failed",
      recordAudit: true,
      isTurnRetry,
      bodiesById,
      snapshotChangedIds,
      policy: options.policy,
      ...(resolvedWorkspaceRoot === undefined ? {} : { resolvedWorkspaceRoot }),
    });
  }
}
