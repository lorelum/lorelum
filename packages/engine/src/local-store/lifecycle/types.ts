import type { ValidationIssue } from "@lorelum/format";

import type { RevisionDelta } from "../model";
import type { PackUpdateSource } from "../storage/manifest/update-source";

export interface InstallOptions {
  readonly source: PackUpdateSource;
}

export interface UpgradeOptions extends InstallOptions {
  /** Only an explicit single-Pack update may correct a same-digest source. */
  readonly mode?: "explicit";
  /** An implicit selection must still apply at commit time; null means unrecorded. */
  readonly selectedFrom?: PackUpdateSource | null;
}

export interface HigherOnlyUpgradeOptions extends Omit<UpgradeOptions, "mode"> {
  readonly mode: "higher-only";
}

export interface UnchangedPackVersion {
  readonly status: "unchanged";
  readonly version: string;
}

export interface InstalledPackVersion {
  readonly name: string;
  readonly version: string;
  /** Absent: use the default. Null: recorded but unusable; require an explicit replacement. */
  readonly updateSource?: PackUpdateSource | null;
}

export interface MigratePackLayoutResult {
  readonly layoutVersion: 2;
  readonly migrated: number;
}

/** The committed tuple + diagnostics shared by every mutation result (ADR 0007 §13). */
export interface MutationResultBase {
  generation: number;
  effectiveRevision: number;
  delta: RevisionDelta;
  /** Non-blocking validatePack warnings/infos surfaced for the CLI. */
  diagnostics: readonly ValidationIssue[];
  /** True when post-commit artifact cleanup failed and is retryable later. */
  cleanupPending: boolean;
  /** Oldest durable outbox row still awaiting vector-hook delivery. */
  notificationPending?: { revision: number; error: unknown } | undefined;
}

export interface InstallResult extends MutationResultBase {
  /** Digest of the canonical sealed Pack artifact active after the operation. */
  artifactDigest: string;
  /** Public current view of the Pack activated by this operation. */
  packRoot: string;
  /** True when neither the active artifact nor its update source changed. */
  idempotent: boolean;
}

export interface UninstallResult extends MutationResultBase {}

export interface ReindexResult extends MutationResultBase {}

/** Post-commit vector seam (ADR 0007 §4): default no-op, serial in revision order. */
export type EffectiveRevisionHook = (
  revision: number,
  delta: RevisionDelta,
) => void | Promise<void>;
