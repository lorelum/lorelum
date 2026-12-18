import { randomUUID } from "node:crypto";
import { open, rename, unlink } from "node:fs/promises";
import { join } from "node:path";

import {
  EMPTY_HINT_STATE,
  HINT_STATE_FILENAME,
  MAX_PINNED_HINTS,
  READS_FILENAME,
  SessionStorageError,
  buildHintWorkingSetView,
  loadSessionHintFilesFromDirectory,
  type HintWorkingSetState,
  type HintWorkingSetView,
  type WorkingSetHintItem,
} from "@lorelum/engine";

import { BackendError } from "../../protocol/errors";
import type { SessionRef } from "../sessions/model";
import {
  ensureSessionDirectory,
  existingSessionDirectory,
  type SessionService,
} from "../sessions/service";

export { MAX_PINNED_HINTS, READS_FILENAME };
export const STATE_FILENAME = HINT_STATE_FILENAME;
export type { HintWorkingSetState, HintWorkingSetView, WorkingSetHintItem };

export type HintWorkingSetErrorCode = "hint.not-found" | "hint.pin-limit";

export class HintWorkingSetError extends Error {
  readonly code: HintWorkingSetErrorCode;

  constructor(code: HintWorkingSetErrorCode, message: string) {
    super(message);
    this.name = "HintWorkingSetError";
    this.code = code;
  }
}

function mapSessionStorageError(error: unknown): never {
  if (error instanceof BackendError) throw error;
  if (error instanceof SessionStorageError) {
    if (error.code === "session.state-invalid") {
      throw new BackendError("backend.state-invalid", { cause: error });
    }
    if (error.code === "session.invalid") {
      throw new BackendError("backend.invalid-request", { cause: error });
    }
    throw new BackendError("backend.failed", { cause: error });
  }
  throw error;
}

async function loadSessionFilesFromDirectory(sessionDirectory: string): Promise<{
  readonly lines: readonly string[];
  readonly state: HintWorkingSetState;
}> {
  try {
    return await loadSessionHintFilesFromDirectory(sessionDirectory);
  } catch (error) {
    mapSessionStorageError(error);
  }
}

async function loadSessionFiles(
  sessions: SessionService,
  session: SessionRef,
): Promise<{
  readonly lines: readonly string[];
  readonly state: HintWorkingSetState;
}> {
  const sessionDirectory = await existingSessionDirectory(sessions, session);
  if (sessionDirectory === undefined) {
    return { lines: [], state: EMPTY_HINT_STATE };
  }
  return loadSessionFilesFromDirectory(sessionDirectory);
}

async function writeState(
  sessions: SessionService,
  session: SessionRef,
  state: HintWorkingSetState,
): Promise<void> {
  const directory = await ensureSessionDirectory(sessions, session);
  const targetPath = join(directory, STATE_FILENAME);
  const temporaryPath = join(directory, `hint-state.${process.pid}.${randomUUID()}.tmp`);
  const file = await open(temporaryPath, "wx", 0o600);
  try {
    await file.writeFile(`${JSON.stringify(state)}\n`, "utf8");
  } catch (error) {
    await file.close().catch(() => {});
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }
  await file.close();
  try {
    await rename(temporaryPath, targetPath);
  } catch (error) {
    await unlink(temporaryPath).catch(() => {});
    throw error;
  }
}

/** Load only active hints from a verified session directory, skipping cleared historical lines. */
export async function loadActiveHintsFromDirectory(
  sessionDirectory: string,
  session: SessionRef,
): Promise<readonly WorkingSetHintItem[]> {
  const { lines, state } = await loadSessionFilesFromDirectory(sessionDirectory);
  return buildHintWorkingSetView(lines, session, state, true).view.items;
}

/** Load active read-Practice hints for one session, applying `hint-state.json` if present. */
export async function loadHintWorkingSet(
  sessions: SessionService,
  session: SessionRef,
): Promise<HintWorkingSetView> {
  const { lines, state } = await loadSessionFiles(sessions, session);
  return buildHintWorkingSetView(lines, session, state).view;
}

/** Hide all previously read Practices in this session while keeping `practice-reads.jsonl` append-only. */
export async function clearHintWorkingSet(
  sessions: SessionService,
  session: SessionRef,
): Promise<{ readonly clearedCount: number; readonly clearedBeforeLine: number }> {
  const { lines, state } = await loadSessionFiles(sessions, session);
  const { view } = buildHintWorkingSetView(lines, session, state);
  if (view.historicalReadCount === 0) {
    return { clearedCount: 0, clearedBeforeLine: 0 };
  }
  await writeState(sessions, session, {
    clearedBeforeLine: lines.length,
    droppedBeforeLine: {},
    pinned: [],
  });
  return { clearedCount: view.items.length, clearedBeforeLine: lines.length };
}

/** Hide one Practice from active hints until it is explicitly read again via `lore get`. */
export async function dropHintFromWorkingSet(
  sessions: SessionService,
  session: SessionRef,
  practiceId: string,
): Promise<{ readonly id: string; readonly changed: boolean; readonly unpinned: boolean }> {
  const { lines, state } = await loadSessionFiles(sessions, session);
  const { activeById, normalizedState } = buildHintWorkingSetView(lines, session, state);
  if (!activeById.has(practiceId)) {
    return { id: practiceId, changed: false, unpinned: false };
  }
  const unpinned = normalizedState.pinned.includes(practiceId);
  await writeState(sessions, session, {
    clearedBeforeLine: normalizedState.clearedBeforeLine,
    droppedBeforeLine: {
      ...normalizedState.droppedBeforeLine,
      [practiceId]: lines.length,
    },
    pinned: normalizedState.pinned.filter((id) => id !== practiceId),
  });
  return { id: practiceId, changed: true, unpinned };
}

/** Pin an active read Practice so it stays ahead of recent reads (up to MAX_PINNED_HINTS). */
export async function pinHintInWorkingSet(
  sessions: SessionService,
  session: SessionRef,
  practiceId: string,
): Promise<{ readonly id: string; readonly changed: boolean; readonly pinnedCount: number }> {
  const { lines, state } = await loadSessionFiles(sessions, session);
  const { view, activeById, normalizedState } = buildHintWorkingSetView(lines, session, state);
  if (!activeById.has(practiceId)) {
    throw new HintWorkingSetError(
      "hint.not-found",
      `Practice "${practiceId}" is not in this session's active read hints; run \`lore get ${practiceId}\` first.`,
    );
  }
  if (view.pinned.includes(practiceId)) {
    return { id: practiceId, changed: false, pinnedCount: view.pinned.length };
  }
  if (view.pinned.length >= MAX_PINNED_HINTS) {
    throw new HintWorkingSetError(
      "hint.pin-limit",
      `At most ${MAX_PINNED_HINTS} Practices can be pinned per session; unpin one first with \`lore hint unpin <practice-id>\`.`,
    );
  }
  const nextPinned = [...view.pinned, practiceId];
  await writeState(sessions, session, {
    clearedBeforeLine: normalizedState.clearedBeforeLine,
    droppedBeforeLine: normalizedState.droppedBeforeLine,
    pinned: nextPinned,
  });
  return { id: practiceId, changed: true, pinnedCount: nextPinned.length };
}

/** Remove pin priority from a Practice while leaving it in normal active hints. */
export async function unpinHintInWorkingSet(
  sessions: SessionService,
  session: SessionRef,
  practiceId: string,
): Promise<{ readonly id: string; readonly changed: boolean; readonly pinnedCount: number }> {
  const { lines, state } = await loadSessionFiles(sessions, session);
  const { view, normalizedState } = buildHintWorkingSetView(lines, session, state);
  if (!normalizedState.pinned.includes(practiceId)) {
    return { id: practiceId, changed: false, pinnedCount: view.pinned.length };
  }
  const nextPinned = normalizedState.pinned.filter((id) => id !== practiceId);
  await writeState(sessions, session, {
    clearedBeforeLine: normalizedState.clearedBeforeLine,
    droppedBeforeLine: normalizedState.droppedBeforeLine,
    pinned: nextPinned,
  });
  const activePinnedCount = view.pinned.filter((id) => id !== practiceId).length;
  return { id: practiceId, changed: true, pinnedCount: activePinnedCount };
}
