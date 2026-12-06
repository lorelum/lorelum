import { asc, gt, lt } from "drizzle-orm";

import type { RevisionDelta } from "../../model";
import { effectiveRevisionLog } from "../../../persistence/schemas/local-store";
import type { LocalStoreDatabase } from "../../../persistence/schemas/database-types";

import { SqliteStateError } from "../errors";
import { parseRevisionDelta, serializeRevisionDelta } from "./revision-delta";

export interface EffectiveRevisionLogEntry {
  readonly revision: number;
  readonly delta: RevisionDelta;
}

export const EFFECTIVE_REVISION_LOG_RETENTION = 1_024;

/** Append a canonical-state change record in the caller's write transaction. */
export function appendEffectiveRevisionLog(
  database: LocalStoreDatabase,
  revision: number,
  delta: RevisionDelta,
): void {
  try {
    if (!Number.isSafeInteger(revision) || revision < 0) {
      throw new SqliteStateError("effective revision log row is malformed");
    }
    database
      .insert(effectiveRevisionLog)
      .values({
        revision,
        deltaJson: serializeRevisionDelta(delta),
        createdAt: new Date().toISOString(),
      })
      .run();
    const minimumRevision = revision - (EFFECTIVE_REVISION_LOG_RETENTION - 1);
    if (minimumRevision > 0) {
      database
        .delete(effectiveRevisionLog)
        .where(lt(effectiveRevisionLog.revision, minimumRevision))
        .run();
    }
  } catch (error) {
    if (error instanceof SqliteStateError) throw error;
    throw new SqliteStateError("cannot append effective revision log", error);
  }
}

/** Read retained change records after a checkpoint, in strict revision order. */
export function readEffectiveRevisionLog(
  database: LocalStoreDatabase,
  afterRevision: number,
): readonly EffectiveRevisionLogEntry[] {
  try {
    if (!Number.isSafeInteger(afterRevision) || afterRevision < 0) {
      throw new SqliteStateError("effective revision log row is malformed");
    }
    const rows = database
      .select({
        revision: effectiveRevisionLog.revision,
        deltaJson: effectiveRevisionLog.deltaJson,
      })
      .from(effectiveRevisionLog)
      .where(gt(effectiveRevisionLog.revision, afterRevision))
      .orderBy(asc(effectiveRevisionLog.revision))
      .all();
    return rows.map((row) => ({
      revision: row.revision,
      delta: parseRevisionDelta(row.deltaJson),
    }));
  } catch (error) {
    if (error instanceof SqliteStateError) throw error;
    throw new SqliteStateError("cannot read effective revision log", error);
  }
}
