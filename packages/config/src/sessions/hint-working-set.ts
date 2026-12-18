import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import {
  SessionStorageError,
  existingPrivateSessionDirectory,
  hasErrorCode,
  type SessionRef,
} from "./session-path";

export const MAX_PINNED_HINTS = 3;
export const READS_FILENAME = "practice-reads.jsonl";
export const HINT_STATE_FILENAME = "hint-state.json";
const MAX_STATE_BYTES = 512 * 1024;

export interface SessionReadHint {
  readonly id: string;
  readonly digest: string;
  readonly title: string;
  readonly appliesWhen?: string;
}

export interface HintWorkingSetState {
  readonly clearedBeforeLine: number;
  readonly droppedBeforeLine: Readonly<Record<string, number>>;
  readonly pinned: readonly string[];
}

export interface WorkingSetHintItem extends SessionReadHint {
  readonly pinned: boolean;
}

export interface HintWorkingSetView {
  readonly items: readonly WorkingSetHintItem[];
  readonly pinned: readonly string[];
  readonly historicalReadCount: number;
  readonly hiddenCount: number;
  readonly lineCount: number;
}

export interface BuiltHintWorkingSet {
  readonly view: HintWorkingSetView;
  readonly activeById: ReadonlyMap<string, SessionReadHint>;
  readonly normalizedState: HintWorkingSetState;
  /** IDs explicitly dropped after their latest read and not re-read since. */
  readonly effectivelyDroppedIds: ReadonlySet<string>;
}

export interface SessionHintSnapshot {
  readonly activeReadDigests: ReadonlyMap<string, string>;
  readonly droppedIds: ReadonlySet<string>;
}

export const EMPTY_HINT_STATE: HintWorkingSetState = Object.freeze({
  clearedBeforeLine: 0,
  droppedBeforeLine: Object.freeze({}),
  pinned: Object.freeze([]),
});

const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function splitJsonlLines(contents: string): string[] {
  const lines = contents.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** Fast structural validator for persisted `practice-reads.jsonl` lines. */
export function parsePersistedHint(
  record: unknown,
  session: SessionRef,
): SessionReadHint | undefined {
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

export function parseHintState(raw: string): HintWorkingSetState {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return EMPTY_HINT_STATE;
    }
    const record = parsed as Record<string, unknown>;
    if (!isNonNegativeInteger(record.clearedBeforeLine)) {
      return EMPTY_HINT_STATE;
    }
    const clearedBeforeLine = record.clearedBeforeLine;

    if (
      typeof record.droppedBeforeLine !== "object" ||
      record.droppedBeforeLine === null ||
      Array.isArray(record.droppedBeforeLine)
    ) {
      return EMPTY_HINT_STATE;
    }
    const droppedBeforeLine: Record<string, number> = {};
    for (const [id, line] of Object.entries(record.droppedBeforeLine as Record<string, unknown>)) {
      if (id.length === 0 || !isNonNegativeInteger(line)) {
        return EMPTY_HINT_STATE;
      }
      droppedBeforeLine[id] = line;
    }

    if (!Array.isArray(record.pinned)) {
      return EMPTY_HINT_STATE;
    }
    const pinned: string[] = [];
    const seen = new Set<string>();
    for (const entry of record.pinned) {
      if (typeof entry !== "string" || entry.length === 0) {
        return EMPTY_HINT_STATE;
      }
      if (!seen.has(entry)) {
        seen.add(entry);
        pinned.push(entry);
      }
    }

    return { clearedBeforeLine, droppedBeforeLine, pinned };
  } catch {
    return EMPTY_HINT_STATE;
  }
}

/**
 * Safely read a private session file (`O_NOFOLLOW`, `O_NONBLOCK`, `nlink <= 1`, uid & 0600 on POSIX).
 * Preserves open-FD readability across atomic replacements (`nlink === 0` is allowed after open).
 */
export async function readPrivateSessionTextFile(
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
        if (options.strict) {
          throw new SessionStorageError(
            "session.state-invalid",
            `Private session file ${path} failed safety checks.`,
          );
        }
        return undefined;
      }
      return await file.readFile("utf8");
    } finally {
      await file.close();
    }
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) return undefined;
    if (!options.strict) return undefined;
    if (error instanceof SessionStorageError) throw error;
    if (
      hasErrorCode(error, "ELOOP") ||
      hasErrorCode(error, "EMLINK") ||
      hasErrorCode(error, "EISDIR")
    ) {
      throw new SessionStorageError("session.state-invalid", `Unsafe session file ${path}.`, {
        cause: error,
      });
    }
    throw new SessionStorageError("session.io", `Could not read session file ${path}.`, {
      cause: error,
    });
  }
}

/**
 * Read `hint-state.json` BEFORE append-only `practice-reads.jsonl` so concurrent append+clear
 * never pairs an older reads line count with a newer clear watermark.
 */
export async function loadSessionHintFilesFromDirectory(sessionDirectory: string): Promise<{
  readonly lines: readonly string[];
  readonly state: HintWorkingSetState;
}> {
  const stateRaw = await readPrivateSessionTextFile(join(sessionDirectory, HINT_STATE_FILENAME), {
    maxBytes: MAX_STATE_BYTES,
    strict: false,
  });
  const readsRaw = await readPrivateSessionTextFile(join(sessionDirectory, READS_FILENAME), {
    strict: true,
  });
  return {
    lines: readsRaw === undefined ? [] : splitJsonlLines(readsRaw),
    state: stateRaw === undefined ? EMPTY_HINT_STATE : parseHintState(stateRaw),
  };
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

export function buildHintWorkingSetView(
  lines: readonly string[],
  session: SessionRef,
  rawState: HintWorkingSetState,
  activeOnly = false,
): BuiltHintWorkingSet {
  const normalizedState = normalizeStateForLines(rawState, lines.length);
  const historicalIds = activeOnly ? undefined : new Set<string>();
  const activeById = new Map<string, SessionReadHint>();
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

  // Effectively dropped: present in normalized droppedBeforeLine AND not re-read after the drop.
  const effectivelyDroppedIds = new Set<string>();
  for (const id of Object.keys(normalizedState.droppedBeforeLine)) {
    if (!activeById.has(id)) {
      effectivelyDroppedIds.add(id);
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
    effectivelyDroppedIds,
  };
}

/** Offline read-only snapshot of active read digests and effective drops for trigger evaluation. */
export async function loadSessionHintSnapshot(
  sessionsDirectory: string,
  session: SessionRef,
): Promise<SessionHintSnapshot> {
  const sessionDirectory = await existingPrivateSessionDirectory(sessionsDirectory, session);
  if (sessionDirectory === undefined) {
    return {
      activeReadDigests: new Map(),
      droppedIds: new Set(),
    };
  }
  const { lines, state } = await loadSessionHintFilesFromDirectory(sessionDirectory);
  const { activeById, effectivelyDroppedIds } = buildHintWorkingSetView(
    lines,
    session,
    state,
    true,
  );
  const activeReadDigests = new Map<string, string>();
  for (const [id, hint] of activeById) {
    activeReadDigests.set(id, hint.digest);
  }
  return {
    activeReadDigests,
    droppedIds: effectivelyDroppedIds,
  };
}
