import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import { BackendError } from "../../protocol/errors";
import { hasCode } from "../../runtime/runtime-state";
import type { SessionRef } from "../sessions/model";
import {
  ensureSessionDirectory,
  existingSessionDirectory,
  type SessionService,
} from "../sessions/service";
import type { ReadHint } from "./model";

export const MAX_PINNED_HINTS = 3;

export const READS_FILENAME = "practice-reads.jsonl";
export const STATE_FILENAME = "hint-state.json";
const MAX_STATE_BYTES = 512 * 1024;

export type HintWorkingSetErrorCode = "hint.not-found" | "hint.pin-limit";

export class HintWorkingSetError extends Error {
  readonly code: HintWorkingSetErrorCode;

  constructor(code: HintWorkingSetErrorCode, message: string) {
    super(message);
    this.name = "HintWorkingSetError";
    this.code = code;
  }
}

export interface HintWorkingSetState {
  readonly clearedBeforeLine: number;
  readonly droppedBeforeLine: Readonly<Record<string, number>>;
  readonly pinned: readonly string[];
}

export interface WorkingSetHintItem extends ReadHint {
  readonly pinned: boolean;
}

export interface HintWorkingSetView {
  readonly items: readonly WorkingSetHintItem[];
  readonly pinned: readonly string[];
  readonly historicalReadCount: number;
  readonly hiddenCount: number;
  readonly lineCount: number;
}

const EMPTY_STATE: HintWorkingSetState = Object.freeze({
  clearedBeforeLine: 0,
  droppedBeforeLine: Object.freeze({}),
  pinned: Object.freeze([]),
});

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function splitLines(contents: string): string[] {
  const lines = contents.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/** Fast structural validator for our own daemon-written JSONL lines. */
function parsePersistedHint(record: unknown, session: SessionRef): ReadHint | undefined {
  if (typeof record !== "object" || record === null) return undefined;
  const entry = record as Record<string, unknown>;
  if (entry.hostKey !== session.hostKey || entry.sessionId !== session.sessionId) return undefined;
  if (typeof entry.cwd !== "string" || entry.cwd.length === 0 || !isAbsolute(entry.cwd)) {
    return undefined;
  }
  if (typeof entry.readAt !== "string" || !ISO_DATETIME_RE.test(entry.readAt)) return undefined;
  const rawHint = entry.hint;
  if (typeof rawHint !== "object" || rawHint === null) return undefined;
  const hint = rawHint as Record<string, unknown>;
  if (
    typeof hint.id !== "string" ||
    hint.id.length === 0 ||
    hint.id.length > 1_024 ||
    typeof hint.digest !== "string" ||
    hint.digest.length === 0 ||
    hint.digest.length > 256 ||
    typeof hint.title !== "string" ||
    hint.title.length === 0 ||
    hint.title.length > 4_096
  ) {
    return undefined;
  }
  if (
    hint.appliesWhen !== undefined &&
    (typeof hint.appliesWhen !== "string" || hint.appliesWhen.length > 8_192)
  ) {
    return undefined;
  }
  return {
    id: hint.id,
    digest: hint.digest,
    title: hint.title.slice(0, 100),
    ...(hint.appliesWhen === undefined ? {} : { appliesWhen: hint.appliesWhen.slice(0, 120) }),
  };
}

function parseState(raw: string): HintWorkingSetState {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return EMPTY_STATE;
    }
    const record = parsed as Record<string, unknown>;
    if (!isNonNegativeInteger(record.clearedBeforeLine)) {
      return EMPTY_STATE;
    }
    const clearedBeforeLine = record.clearedBeforeLine;

    if (
      typeof record.droppedBeforeLine !== "object" ||
      record.droppedBeforeLine === null ||
      Array.isArray(record.droppedBeforeLine)
    ) {
      return EMPTY_STATE;
    }
    const droppedBeforeLine: Record<string, number> = {};
    for (const [id, line] of Object.entries(record.droppedBeforeLine as Record<string, unknown>)) {
      if (id.length === 0 || !isNonNegativeInteger(line)) {
        return EMPTY_STATE;
      }
      droppedBeforeLine[id] = line;
    }

    if (!Array.isArray(record.pinned)) {
      return EMPTY_STATE;
    }
    const pinned: string[] = [];
    const seen = new Set<string>();
    for (const entry of record.pinned) {
      if (typeof entry !== "string" || entry.length === 0) {
        return EMPTY_STATE;
      }
      if (!seen.has(entry)) {
        seen.add(entry);
        pinned.push(entry);
      }
    }

    return { clearedBeforeLine, droppedBeforeLine, pinned };
  } catch {
    return EMPTY_STATE;
  }
}

async function readPrivateTextFile(
  path: string,
  options: { readonly maxBytes?: number; readonly strict?: boolean } = {},
): Promise<string | undefined> {
  try {
    const file = await open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const details = await file.stat();
      if (
        !details.isFile() ||
        details.nlink > 1 ||
        (options.maxBytes !== undefined && details.size > options.maxBytes) ||
        (process.platform !== "win32" &&
          (details.uid !== process.getuid?.() || (details.mode & 0o077) !== 0))
      ) {
        if (options.strict) throw new BackendError("backend.state-invalid");
        return undefined;
      }
      return await file.readFile("utf8");
    } finally {
      await file.close();
    }
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    if (!options.strict) return undefined;
    if (error instanceof BackendError) throw error;
    if (hasCode(error, "ELOOP") || hasCode(error, "EMLINK") || hasCode(error, "EISDIR")) {
      throw new BackendError("backend.state-invalid", { cause: error });
    }
    throw new BackendError("backend.failed", { cause: error });
  }
}

async function loadSessionFilesFromDirectory(sessionDirectory: string): Promise<{
  readonly lines: readonly string[];
  readonly state: HintWorkingSetState;
}> {
  // Read hint-state.json before append-only practice-reads.jsonl so concurrent append+clear
  // never pairs an older reads line count with a newer clear watermark.
  const stateRaw = await readPrivateTextFile(join(sessionDirectory, STATE_FILENAME), {
    maxBytes: MAX_STATE_BYTES,
    strict: false,
  });
  const readsRaw = await readPrivateTextFile(join(sessionDirectory, READS_FILENAME), {
    strict: true,
  });
  return {
    lines: readsRaw === undefined ? [] : splitLines(readsRaw),
    state: stateRaw === undefined ? EMPTY_STATE : parseState(stateRaw),
  };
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
    return { lines: [], state: EMPTY_STATE };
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

function normalizeStateForLines(
  state: HintWorkingSetState,
  lineCount: number,
): HintWorkingSetState {
  const clearedBeforeLine = state.clearedBeforeLine <= lineCount ? state.clearedBeforeLine : 0;
  const droppedBeforeLine: Record<string, number> = {};
  for (const [id, line] of Object.entries(state.droppedBeforeLine)) {
    if (line > clearedBeforeLine && line <= lineCount) {
      droppedBeforeLine[id] = line;
    }
  }
  return {
    clearedBeforeLine,
    droppedBeforeLine,
    pinned: state.pinned,
  };
}

function buildView(
  lines: readonly string[],
  session: SessionRef,
  rawState: HintWorkingSetState,
  activeOnly = false,
): {
  readonly view: HintWorkingSetView;
  readonly activeById: ReadonlyMap<string, ReadHint>;
  readonly normalizedState: HintWorkingSetState;
} {
  const normalizedState = normalizeStateForLines(rawState, lines.length);
  const historicalIds = activeOnly ? undefined : new Set<string>();
  const activeById = new Map<string, ReadHint>();
  let historicalReadCount = 0;
  const stopAt = activeOnly ? normalizedState.clearedBeforeLine : 0;

  for (let index = lines.length - 1; index >= stopAt; index -= 1) {
    const line = lines[index]!;
    if (line.length === 0) continue;
    try {
      const hint = parsePersistedHint(JSON.parse(line), session);
      if (hint === undefined) continue;
      historicalReadCount += 1;
      const id = hint.id;
      historicalIds?.add(id);

      if (index < normalizedState.clearedBeforeLine) continue;
      const droppedBefore = normalizedState.droppedBeforeLine[id];
      if (droppedBefore !== undefined && index < droppedBefore) continue;
      if (activeById.has(id)) continue;

      activeById.set(id, hint);
    } catch {
      // A damaged or incomplete JSONL line does not hide prior complete records.
    }
  }

  const activePinned: string[] = [];
  const pinnedSet = new Set<string>();
  for (const id of normalizedState.pinned) {
    if (activeById.has(id) && !pinnedSet.has(id) && activePinned.length < MAX_PINNED_HINTS) {
      activePinned.push(id);
      pinnedSet.add(id);
    }
  }

  const items: WorkingSetHintItem[] = [];
  for (const id of activePinned) {
    items.push({ ...activeById.get(id)!, pinned: true });
  }
  for (const [id, hint] of activeById) {
    if (!pinnedSet.has(id)) {
      items.push({ ...hint, pinned: false });
    }
  }

  let hiddenCount = 0;
  if (historicalIds !== undefined) {
    for (const id of historicalIds) {
      if (!activeById.has(id)) hiddenCount += 1;
    }
  }

  return {
    view: {
      items,
      pinned: activePinned,
      historicalReadCount,
      hiddenCount,
      lineCount: lines.length,
    },
    activeById,
    normalizedState,
  };
}

/** Load only active hints from a verified session directory, skipping cleared historical lines. */
export async function loadActiveHintsFromDirectory(
  sessionDirectory: string,
  session: SessionRef,
): Promise<readonly WorkingSetHintItem[]> {
  const { lines, state } = await loadSessionFilesFromDirectory(sessionDirectory);
  return buildView(lines, session, state, true).view.items;
}

/** Load active read-Practice hints for one session, applying `hint-state.json` if present. */
export async function loadHintWorkingSet(
  sessions: SessionService,
  session: SessionRef,
): Promise<HintWorkingSetView> {
  const { lines, state } = await loadSessionFiles(sessions, session);
  return buildView(lines, session, state).view;
}

/** Hide all previously read Practices in this session while keeping `practice-reads.jsonl` append-only. */
export async function clearHintWorkingSet(
  sessions: SessionService,
  session: SessionRef,
): Promise<{ readonly clearedCount: number; readonly clearedBeforeLine: number }> {
  const { lines, state } = await loadSessionFiles(sessions, session);
  const { view } = buildView(lines, session, state);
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
  const { activeById, normalizedState } = buildView(lines, session, state);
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
  const { view, activeById, normalizedState } = buildView(lines, session, state);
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
  const { view, normalizedState } = buildView(lines, session, state);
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
