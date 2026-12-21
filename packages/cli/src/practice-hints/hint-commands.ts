import {
  MAX_PINNED_HINTS,
  HintWorkingSetError,
  clearHintWorkingSet,
  createSessionService,
  dropHintFromWorkingSet,
  loadHintWorkingSet,
  pinHintInWorkingSet,
  unpinHintInWorkingSet,
} from "@lorelum/backend/client";
import { appendTriggerResetIfExists } from "@lorelum/engine";
import { ID_REGEX } from "@lorelum/format/primitives";

import type { JsonSchema, JsonValue } from "../output/protocol.js";
import type { TextRenderer } from "../output/render.js";
import type { CommandDefinition, CommandOption } from "../registry.js";
import { CliError, frameworkErrorCodes, invalidInvocationError } from "../runtime/errors.js";
import {
  HOST_KEYS,
  parseSessionRef,
  sessionRefFromEnvironment,
  type SessionRef,
} from "../runtime/session-ref.js";

export const hintErrorCodes = Object.freeze({
  sessionRequired: "hint.session-required",
  notFound: "hint.not-found",
  pinLimit: "hint.pin-limit",
  writeFailed: "hint.write-failed",
});

export interface HintCommandServices {
  /** Overrides ~/.lorelum/sessions for isolated tests. */
  readonly sessionsDirectory?: string;
  /** Overrides process.env for deterministic session-scope tests. */
  readonly environment?: () => Readonly<Record<string, string | undefined>>;
}

const sessionScopeNote =
  "Uses LORELUM_HOST_KEY and LORELUM_HOST_SESSION_ID inside host-bound shells; pass --host and --session together outside.";

const sessionScopeOptions: readonly CommandOption[] = Object.freeze([
  {
    longFlag: "--host",
    description: "Target host key when running outside a host-bound shell (pair with --session).",
    value: { name: "host-key", required: true },
    optionRequired: false,
    values: [...HOST_KEYS],
  },
  {
    longFlag: "--session",
    description:
      "Target host session ID when running outside a host-bound shell (pair with --host).",
    value: { name: "session-id", required: true },
    optionRequired: false,
  },
]);

const hintItemSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "title", "pinned"],
  properties: {
    id: { type: "string" },
    title: { type: "string" },
    appliesWhen: { type: "string" },
    pinned: { type: "boolean" },
  },
};

const hintListResultSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "hostKey",
    "sessionId",
    "pinned",
    "items",
    "activeCount",
    "historicalReadCount",
    "hiddenCount",
  ],
  properties: {
    hostKey: { type: "string" },
    sessionId: { type: "string" },
    pinned: { type: "array", items: { type: "string" } },
    items: { type: "array", items: hintItemSchema },
    activeCount: { type: "integer" },
    historicalReadCount: { type: "integer" },
    hiddenCount: { type: "integer" },
  },
};

const hintClearResultSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["hostKey", "sessionId", "state", "clearedCount"],
  properties: {
    hostKey: { type: "string" },
    sessionId: { type: "string" },
    state: { const: "cleared" },
    clearedCount: { type: "integer" },
  },
};

const hintDropResultSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["hostKey", "sessionId", "id", "state", "changed", "unpinned"],
  properties: {
    hostKey: { type: "string" },
    sessionId: { type: "string" },
    id: { type: "string" },
    state: { const: "dropped" },
    changed: { type: "boolean" },
    unpinned: { type: "boolean" },
  },
};

const hintPinResultSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["hostKey", "sessionId", "id", "state", "changed", "pinnedCount", "maxPinned"],
  properties: {
    hostKey: { type: "string" },
    sessionId: { type: "string" },
    id: { type: "string" },
    state: { const: "pinned" },
    changed: { type: "boolean" },
    pinnedCount: { type: "integer" },
    maxPinned: { type: "integer" },
  },
};

const hintUnpinResultSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["hostKey", "sessionId", "id", "state", "changed", "pinnedCount"],
  properties: {
    hostKey: { type: "string" },
    sessionId: { type: "string" },
    id: { type: "string" },
    state: { const: "unpinned" },
    changed: { type: "boolean" },
    pinnedCount: { type: "integer" },
  },
};

function optionString(
  options: Readonly<Record<string, unknown>>,
  name: string,
): string | undefined {
  const value = options[name];
  return typeof value === "string" ? value : undefined;
}

function resolveSessionScope(
  options: Readonly<Record<string, unknown>>,
  environment: Readonly<Record<string, string | undefined>>,
): SessionRef {
  const explicitHost = optionString(options, "host");
  const explicitSession = optionString(options, "session");
  if (explicitHost !== undefined || explicitSession !== undefined) {
    if (explicitHost === undefined || explicitSession === undefined) {
      throw new CliError(
        hintErrorCodes.sessionRequired,
        "Pass both --host <host-key> and --session <session-id> together, or omit both inside a host-bound shell.",
      );
    }
    const parsed = parseSessionRef(explicitHost, explicitSession);
    if (parsed === undefined) {
      throw invalidInvocationError(
        "Provide a supported --host and a single-segment safe --session ID.",
      );
    }
    return parsed;
  }

  const parsed = sessionRefFromEnvironment(environment);
  if (parsed === undefined) {
    throw new CliError(
      hintErrorCodes.sessionRequired,
      "No active host session found. Run inside a host-bound shell or pass --host <host-key> --session <session-id>.",
    );
  }
  return parsed;
}

function requirePracticeId(id: string | undefined, commandPath: string): string {
  if (id === undefined || !ID_REGEX.test(id)) {
    throw invalidInvocationError(
      `Provide a valid Practice ID. Run lore ${commandPath} --help for usage.`,
    );
  }
  return id;
}

function mapWriteError(error: unknown): never {
  if (error instanceof CliError) throw error;
  if (error instanceof HintWorkingSetError) {
    throw new CliError(error.code, error.message, undefined, { cause: error });
  }
  throw new CliError(
    hintErrorCodes.writeFailed,
    "Could not save the session hint state. No changes were applied.",
    undefined,
    { cause: error },
  );
}

function isRecord(value: JsonValue): value is Readonly<Record<string, JsonValue>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const renderHintListText: TextRenderer = (data, fallback) => {
  if (!isRecord(data) || !Array.isArray(data.items) || !Array.isArray(data.pinned)) {
    return fallback(data);
  }
  const hostKey = typeof data.hostKey === "string" ? data.hostKey : "";
  const sessionId = typeof data.sessionId === "string" ? data.sessionId : "";
  const hiddenCount = typeof data.hiddenCount === "number" ? data.hiddenCount : 0;
  const lines = [`Session: ${hostKey}/${sessionId}`];

  if (data.items.length === 0) {
    lines.push(
      hiddenCount > 0
        ? `No active read-Practice hints (${hiddenCount} hidden from earlier reads).`
        : "No active read-Practice hints.",
    );
    return lines.join("\n");
  }

  lines.push(
    `Active hints: ${data.items.length} (pinned: ${data.pinned.length}/${MAX_PINNED_HINTS}, hidden: ${hiddenCount})`,
    "",
  );
  for (const rawItem of data.items) {
    if (!isRecord(rawItem)) continue;
    const id = typeof rawItem.id === "string" ? rawItem.id : "";
    const title = typeof rawItem.title === "string" ? rawItem.title : "";
    const pinned = rawItem.pinned === true;
    const appliesWhen = typeof rawItem.appliesWhen === "string" ? rawItem.appliesWhen : "";
    lines.push(pinned ? `- [pinned] ${id} — ${title}` : `- ${id} — ${title}`);
    if (appliesWhen.length > 0) {
      lines.push(`  Applies when: ${appliesWhen}`);
    }
  }
  return lines.join("\n");
};

const renderHintClearText: TextRenderer = (data, fallback) => {
  if (!isRecord(data) || typeof data.clearedCount !== "number") return fallback(data);
  const label = `${String(data.hostKey)}/${String(data.sessionId)}`;
  if (data.clearedCount === 0) {
    return `Cleared session ${label}: no active hints to clear.`;
  }
  const noun = data.clearedCount === 1 ? "hint" : "hints";
  return `Cleared ${data.clearedCount} active ${noun} for session ${label}.`;
};

const renderHintDropText: TextRenderer = (data, fallback) => {
  if (!isRecord(data) || typeof data.id !== "string" || typeof data.changed !== "boolean") {
    return fallback(data);
  }
  const label = `${String(data.hostKey)}/${String(data.sessionId)}`;
  if (!data.changed) {
    return `${data.id} is already absent from active hints for session ${label}.`;
  }
  return data.unpinned === true
    ? `Dropped ${data.id} (and removed pin) from session ${label}.`
    : `Dropped ${data.id} from session ${label}.`;
};

const renderHintPinText: TextRenderer = (data, fallback) => {
  if (
    !isRecord(data) ||
    typeof data.id !== "string" ||
    typeof data.changed !== "boolean" ||
    typeof data.pinnedCount !== "number" ||
    typeof data.maxPinned !== "number"
  ) {
    return fallback(data);
  }
  const label = `${String(data.hostKey)}/${String(data.sessionId)}`;
  return data.changed
    ? `Pinned ${data.id} (${data.pinnedCount}/${data.maxPinned}) in session ${label}.`
    : `${data.id} is already pinned (${data.pinnedCount}/${data.maxPinned}) in session ${label}.`;
};

const renderHintUnpinText: TextRenderer = (data, fallback) => {
  if (
    !isRecord(data) ||
    typeof data.id !== "string" ||
    typeof data.changed !== "boolean" ||
    typeof data.pinnedCount !== "number"
  ) {
    return fallback(data);
  }
  const label = `${String(data.hostKey)}/${String(data.sessionId)}`;
  return data.changed
    ? `Unpinned ${data.id} (${data.pinnedCount} pinned remaining) in session ${label}.`
    : `${data.id} is not pinned in session ${label}.`;
};

/** Local session read-Practice working-set commands; never start Backend or mutate history logs. */
export function createHintCommands(
  services: HintCommandServices = {},
): readonly CommandDefinition[] {
  const readEnvironment = services.environment ?? (() => process.env);
  const sessions = () =>
    createSessionService(
      services.sessionsDirectory === undefined
        ? {}
        : { sessionsDirectory: services.sessionsDirectory },
    );

  return Object.freeze([
    {
      name: "hint.list",
      summary: "List active read-Practice hints for the current or selected host session.",
      positionals: [],
      options: sessionScopeOptions,
      textRenderer: renderHintListText,
      resultSchema: hintListResultSchema,
      errorCodes: [...frameworkErrorCodes, hintErrorCodes.sessionRequired],
      exitCodes: [0, 2],
      help: {
        notes: [sessionScopeNote],
        examples: [{ args: [] }, { args: ["--host", "agy", "--session", "<sessionId>"] }],
      },
      async handler(invocation) {
        const session = resolveSessionScope(invocation.options, readEnvironment());
        const view = await loadHintWorkingSet(sessions(), session);
        return {
          data: {
            hostKey: session.hostKey,
            sessionId: session.sessionId,
            pinned: [...view.pinned],
            items: view.items.map((item) => ({
              id: item.id,
              title: item.title,
              ...(item.appliesWhen === undefined ? {} : { appliesWhen: item.appliesWhen }),
              pinned: item.pinned,
            })),
            activeCount: view.items.length,
            historicalReadCount: view.historicalReadCount,
            hiddenCount: view.hiddenCount,
          },
        };
      },
    },
    {
      name: "hint.clear",
      summary: "Clear active read-Practice hints for this session without deleting read history.",
      positionals: [],
      options: sessionScopeOptions,
      textRenderer: renderHintClearText,
      resultSchema: hintClearResultSchema,
      errorCodes: [
        ...frameworkErrorCodes,
        hintErrorCodes.sessionRequired,
        hintErrorCodes.writeFailed,
      ],
      exitCodes: [0, 2],
      help: {
        notes: [
          sessionScopeNote,
          "Hides prior reads for this session without modifying read history; later `lore get` calls re-enter active hints.",
        ],
        examples: [{ args: [] }],
      },
      async handler(invocation) {
        const session = resolveSessionScope(invocation.options, readEnvironment());
        const sessionService = sessions();
        let result: { readonly clearedCount: number; readonly clearedBeforeLine: number };
        try {
          result = await clearHintWorkingSet(sessionService, session);
        } catch (error) {
          mapWriteError(error);
        }
        try {
          await appendTriggerResetIfExists(sessionService.sessionsDirectory, session, "hint-clear");
        } catch (error) {
          throw new CliError(
            hintErrorCodes.writeFailed,
            "Cleared session read hints, but failed to reset the auto-trigger phase boundary. Check ~/.lorelum/sessions permissions and re-run `lore hint clear`.",
            undefined,
            { cause: error },
          );
        }
        return {
          data: {
            hostKey: session.hostKey,
            sessionId: session.sessionId,
            state: "cleared",
            clearedCount: result.clearedCount,
          },
        };
      },
    },
    {
      name: "hint.drop",
      summary: "Remove one Practice from this session's active read hints until read again.",
      positionals: [{ name: "practice-id", required: true }],
      options: sessionScopeOptions,
      textRenderer: renderHintDropText,
      resultSchema: hintDropResultSchema,
      errorCodes: [
        ...frameworkErrorCodes,
        hintErrorCodes.sessionRequired,
        hintErrorCodes.writeFailed,
      ],
      exitCodes: [0, 2],
      help: {
        notes: [sessionScopeNote],
        examples: [{ args: ["agentic-coding.delivery.lead-with-engineering-conclusion"] }],
      },
      async handler(invocation) {
        const practiceId = requirePracticeId(invocation.positionals[0], "hint drop");
        const session = resolveSessionScope(invocation.options, readEnvironment());
        try {
          const result = await dropHintFromWorkingSet(sessions(), session, practiceId);
          return {
            data: {
              hostKey: session.hostKey,
              sessionId: session.sessionId,
              id: result.id,
              state: "dropped",
              changed: result.changed,
              unpinned: result.unpinned,
            },
          };
        } catch (error) {
          mapWriteError(error);
        }
      },
    },
    {
      name: "hint.pin",
      summary: "Pin an active read Practice so it stays ahead of recent reads in this session.",
      positionals: [{ name: "practice-id", required: true }],
      options: sessionScopeOptions,
      textRenderer: renderHintPinText,
      resultSchema: hintPinResultSchema,
      errorCodes: [
        ...frameworkErrorCodes,
        hintErrorCodes.sessionRequired,
        hintErrorCodes.notFound,
        hintErrorCodes.pinLimit,
        hintErrorCodes.writeFailed,
      ],
      exitCodes: [0, 2],
      help: {
        notes: [
          sessionScopeNote,
          `Only Practices in this session's active read hints can be pinned (max ${MAX_PINNED_HINTS} per session).`,
        ],
        examples: [{ args: ["agentic-coding.delivery.lead-with-engineering-conclusion"] }],
      },
      async handler(invocation) {
        const practiceId = requirePracticeId(invocation.positionals[0], "hint pin");
        const session = resolveSessionScope(invocation.options, readEnvironment());
        try {
          const result = await pinHintInWorkingSet(sessions(), session, practiceId);
          return {
            data: {
              hostKey: session.hostKey,
              sessionId: session.sessionId,
              id: result.id,
              state: "pinned",
              changed: result.changed,
              pinnedCount: result.pinnedCount,
              maxPinned: MAX_PINNED_HINTS,
            },
          };
        } catch (error) {
          mapWriteError(error);
        }
      },
    },
    {
      name: "hint.unpin",
      summary: "Remove pin priority from a Practice while keeping it in active session hints.",
      positionals: [{ name: "practice-id", required: true }],
      options: sessionScopeOptions,
      textRenderer: renderHintUnpinText,
      resultSchema: hintUnpinResultSchema,
      errorCodes: [
        ...frameworkErrorCodes,
        hintErrorCodes.sessionRequired,
        hintErrorCodes.writeFailed,
      ],
      exitCodes: [0, 2],
      help: {
        notes: [sessionScopeNote],
        examples: [{ args: ["agentic-coding.delivery.lead-with-engineering-conclusion"] }],
      },
      async handler(invocation) {
        const practiceId = requirePracticeId(invocation.positionals[0], "hint unpin");
        const session = resolveSessionScope(invocation.options, readEnvironment());
        try {
          const result = await unpinHintInWorkingSet(sessions(), session, practiceId);
          return {
            data: {
              hostKey: session.hostKey,
              sessionId: session.sessionId,
              id: result.id,
              state: "unpinned",
              changed: result.changed,
              pinnedCount: result.pinnedCount,
            },
          };
        } catch (error) {
          mapWriteError(error);
        }
      },
    },
  ]);
}
