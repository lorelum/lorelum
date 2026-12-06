import {
  isHostKey,
  parseSessionRef,
  type HostKey,
  type SessionRef,
} from "../runtime/session-ref.js";
import type { HookHost } from "./types.js";

export interface HookInvocation {
  readonly host: HookHost;
  readonly storeRoot?: string;
  readonly debug?: boolean;
}

export interface HookPayloadMeta {
  readonly event?: string;
  readonly session?: SessionRef;
}

/** Parse once; nonmatching or invalid invocations remain on the ordinary CLI path. */
export function parseHookInvocation(arguments_: readonly string[]): HookInvocation | undefined {
  const positionals: string[] = [];
  let storeRoot: string | undefined;
  let debug = false;
  for (let index = 0; index < arguments_.length; index++) {
    const argument = arguments_[index]!;
    if (argument === "--debug") {
      if (debug) return undefined;
      debug = true;
      continue;
    }
    if (argument === "--store-root") {
      const value = arguments_[index + 1];
      if (storeRoot !== undefined || typeof value !== "string" || value.length === 0)
        return undefined;
      storeRoot = value;
      index++;
      continue;
    }
    if (argument.startsWith("--store-root=")) {
      const value = argument.slice("--store-root=".length);
      if (storeRoot !== undefined || value.length === 0) return undefined;
      storeRoot = value;
      continue;
    }
    positionals.push(argument);
  }
  const host = positionals[1];
  if (positionals.length !== 2 || positionals[0] !== "hook" || !isHostKey(host)) return undefined;
  return {
    host: host as HookHost,
    ...(storeRoot === undefined ? {} : { storeRoot }),
    ...(debug ? { debug } : {}),
  };
}

/** Extracts real event name and validated session reference from parsed Hook stdin payload. */
export function extractHookPayloadMeta(host: HostKey, payload: unknown): HookPayloadMeta {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return {};
  const record = payload as Record<string, unknown>;
  const rawEvent =
    typeof record.hook_event_name === "string"
      ? record.hook_event_name
      : typeof record.hookEventName === "string"
        ? record.hookEventName
        : typeof record.agent_action_name === "string"
          ? record.agent_action_name
          : typeof record.event === "string"
            ? record.event
            : typeof record.action === "string"
              ? record.action
              : undefined;
  const rawSessionId =
    typeof record.session_id === "string"
      ? record.session_id
      : typeof record.conversationId === "string"
        ? record.conversationId
        : typeof record.conversation_id === "string"
          ? record.conversation_id
          : typeof record.rootConversationId === "string"
            ? record.rootConversationId
            : typeof record.trajectory_id === "string"
              ? record.trajectory_id
              : typeof record.sessionId === "string"
                ? record.sessionId
                : undefined;
  const session = parseSessionRef(host, rawSessionId);
  return {
    ...(rawEvent === undefined ? {} : { event: rawEvent }),
    ...(session === undefined ? {} : { session }),
  };
}
