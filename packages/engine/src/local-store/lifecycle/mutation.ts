import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import type { LocalStoreRepository } from "../../persistence/repositories/local-store";
import type { EffectivePractice, PracticeSource } from "../model";
import { installedPackEntriesEqual } from "../storage/manifest/manifest-store";
import { acquireMutationLock } from "../storage/mutation-lock";
import { openLocalStoreRepository } from "../storage/sqlite/database";
import { resetLegacyStoreUnderLock } from "../storage/sqlite/legacy-reset";
import {
  ManifestError,
  SqliteStateError,
  StoreBusyError,
  StoreRecoveryRequiredError,
} from "../storage/errors";
import { runStoreRecovery, type RecoveryResult } from "./recovery";
import type { EffectiveRevisionHook } from "./types";
import type { MutationMetricsObserver } from "../storage/sqlite/mutation-metrics";

export interface MutationContext {
  repository: LocalStoreRepository;
  recovery: RecoveryResult;
}

export interface MutationLockOptions {
  /** Bounded wait for a held lock before StoreBusyError (default 5s). */
  waitMs?: number;
  /** Test seam for proving the lock is released when persistence open fails. */
  openRepository?: ((rootPath: string) => Promise<LocalStoreRepository>) | undefined;
  /** Internal benchmark/test observer; never serialized or returned. */
  metrics?: MutationMetricsObserver | undefined;
}

/**
 * Materialize the active source set from the materialized snapshot. The
 * reader already re-canonicalized every row, so the sources handed to the
 * pure merge rules are trusted.
 */
export function activeSources(
  effectivePractices: readonly EffectivePractice[],
): readonly PracticeSource[] {
  return effectivePractices.flatMap((practice) => practice.sources);
}

/**
 * Run one manifest-mutating operation under the cross-process mutation lock
 * (ADR 0007 §12). Sequencing is frozen by the ADR:
 *
 * Acquire the lock before any recovery side effect. `runStoreRecovery` may
 * rewrite the manifest and remove journals, so running it before the lock can
 * roll back a live writer. The lock owner always performs recovery before the
 * mutation callback is allowed to write new state. Normal mutations verify the
 * manifest tuple and active-Pack rows here; `open()` retains the full artifact
 * and projection audit (ADR 0013).
 *
 * The lock and persistence repository are always released, even when `run`
 * throws.
 */
export async function withStoreMutation<T>(
  rootPath: string,
  run: (context: MutationContext) => Promise<T>,
  options: MutationLockOptions = {},
): Promise<T> {
  // A first install may target the default `~/.lorelum` before it exists.
  // Directory creation is idempotent and must precede atomic lock-file create;
  // recovery and every other store side effect still remain under the lock.
  await mkdir(rootPath, { recursive: true });
  const lock = await acquireMutationLock(rootPath, {
    ...(options.waitMs === undefined ? {} : { waitMs: options.waitMs }),
  });
  let repository: LocalStoreRepository | undefined;
  try {
    await resetLegacyStoreUnderLock(rootPath);
    repository = await (options.openRepository ?? openLocalStoreRepository)(rootPath);
    const recovery = await runStoreRecovery(rootPath, repository);
    if (recovery.metadata !== undefined) {
      const activePacks = repository.readActivePackEntries();
      options.metrics?.recordRead("active_packs", activePacks.length);
      if (!installedPackEntriesEqual(activePacks, recovery.manifest.packs)) {
        throw new StoreRecoveryRequiredError(
          "SQLite Active Pack rows differ from the active manifest",
        );
      }
    }
    options.metrics?.recordRead("local_store_metadata", recovery.metadata === undefined ? 0 : 1);
    return await run({ repository, recovery });
  } catch (error) {
    // A corrupt journal, manifest, or database is shared by all subsequent writers.
    if (error instanceof SqliteStateError || error instanceof ManifestError) {
      throw new StoreRecoveryRequiredError(error.message, error);
    }
    throw error;
  } finally {
    repository?.close();
    await lock.release();
  }
}

/**
 * Drain the durable revision outbox in order. A failed older revision remains
 * queued and prevents later revisions from overtaking it. Delivery is
 * intentionally at-least-once: a crash after the external hook succeeds but
 * before the SQLite acknowledgement may replay the same revision.
 */
async function drainRevisionNotifications(
  repository: LocalStoreRepository,
  hook: EffectiveRevisionHook | undefined,
): Promise<{ revision: number; error: unknown } | undefined> {
  for (;;) {
    const pending = repository.readPendingRevisionNotifications()[0];
    if (pending === undefined) return undefined;
    if (hook === undefined) {
      return {
        revision: pending.revision,
        error: new Error("effective revision hook is not configured"),
      };
    }
    try {
      // eslint-disable-next-line no-await-in-loop -- outbox delivery must remain revision-serial
      await hook(pending.revision, pending.delta);
      repository.deletePendingRevisionNotification(pending.revision);
    } catch (error) {
      return { revision: pending.revision, error };
    }
  }
}

const REVISION_DELIVERY_LOCK_DIRECTORY = "revision-delivery";

/**
 * Drain after the commit lock has been released. A separate non-blocking
 * delivery lock preserves cross-process hook order without deadlocking a hook
 * that starts another LocalStore mutation. A nested delivery reports pending;
 * the outer drainer observes and delivers its newly-enqueued row next.
 */
export async function deliverRevisionNotifications(
  rootPath: string,
  hook: EffectiveRevisionHook | undefined,
  fallbackRevision: number,
): Promise<{ revision: number; error: unknown } | undefined> {
  const deliveryRoot = join(rootPath, REVISION_DELIVERY_LOCK_DIRECTORY);
  await mkdir(deliveryRoot, { recursive: true });
  let lock;
  try {
    lock = await acquireMutationLock(deliveryRoot, { waitMs: 0, pollIntervalMs: 1 });
  } catch (error) {
    if (error instanceof StoreBusyError) {
      let repository: LocalStoreRepository | undefined;
      try {
        repository = await openLocalStoreRepository(rootPath);
        const oldest = repository.readPendingRevisionNotifications()[0];
        return { revision: oldest?.revision ?? fallbackRevision, error };
      } catch {
        return { revision: fallbackRevision, error };
      } finally {
        repository?.close();
      }
    }
    throw error;
  }

  let repository: LocalStoreRepository | undefined;
  try {
    repository = await openLocalStoreRepository(rootPath);
    return await drainRevisionNotifications(repository, hook);
  } catch (error) {
    return { revision: fallbackRevision, error };
  } finally {
    repository?.close();
    await lock.release();
  }
}
