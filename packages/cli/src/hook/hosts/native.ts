import type { Logger } from "@lorelum/log";
import { parseSessionRef, type HostKey, type SessionRef } from "../../runtime/session-ref.js";
import type {
  AutoUpdatePoller,
  CatalogReader,
  HookEndpoint,
  JsonObject,
  ReadHintReader,
  ShellAssociator,
  ShellSyntax,
} from "../types.js";
import { readCatalogWithReadHints, readCatalogWithUpdateNotice } from "../services/catalog.js";
import { optionalEventFallback, readPayload } from "./validation.js";

type NativeHookServices = CatalogReader & {
  readonly autoUpdate: AutoUpdatePoller;
} & ShellAssociator &
  Partial<ReadHintReader>;

interface NativeInput {
  readonly hook_event_name?: unknown;
  readonly session_id?: unknown;
  readonly conversation_id?: unknown;
  readonly source?: unknown;
  readonly tool_name?: unknown;
  readonly tool_input?: unknown;
}

interface NativeHostSpec {
  readonly hostKey: Exclude<HostKey, "agy" | "dsh" | "omp">;
  readonly label: string;
  readonly sessionStartEvent: "SessionStart" | "sessionStart";
  readonly preToolEvents: ReadonlySet<string>;
  readonly noopEvents: ReadonlySet<string>;
  readonly subagentEvents?: ReadonlySet<string>;
  readonly compactHints?: boolean;
  readonly cursorResponseShape?: boolean;
  readonly permissionDecision?: "allow";
  readonly fallback: (payload: unknown) => JsonObject;
  readonly resolveSessionStart: (input: NativeInput) => {
    readonly session: SessionRef | undefined;
    readonly updateEligible: boolean;
  };
  readonly resolvePreToolSession: (input: NativeInput) => SessionRef | undefined;
  readonly resolveSyntax: (toolName: unknown, platform: NodeJS.Platform) => ShellSyntax | undefined;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function createNativeHostEndpoint(
  spec: NativeHostSpec,
  services: NativeHookServices,
  platform: NodeJS.Platform,
  log?: Logger,
): HookEndpoint {
  async function respond(input: NativeInput): Promise<JsonObject> {
    const event = typeof input.hook_event_name === "string" ? input.hook_event_name : undefined;
    if (event === spec.sessionStartEvent) {
      const { session, updateEligible } = spec.resolveSessionStart(input);
      const context =
        spec.compactHints &&
        input.source === "compact" &&
        session !== undefined &&
        services.readHintContext
          ? await readCatalogWithReadHints(
              { readCatalog: services.readCatalog, readHintContext: services.readHintContext },
              session,
            )
          : await readCatalogWithUpdateNotice(services, updateEligible);
      return spec.cursorResponseShape
        ? { additional_context: context }
        : {
            hookSpecificOutput: {
              hookEventName: "SessionStart",
              additionalContext: context,
            },
          };
    }

    if (event !== undefined && spec.subagentEvents?.has(event)) {
      const session = parseSessionRef(spec.hostKey, input.session_id);
      if (session === undefined || services.readHintContext === undefined) return {};
      const context = await services.readHintContext(session);
      return context === undefined
        ? {}
        : {
            hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: context },
          };
    }

    if (event !== undefined && spec.noopEvents.has(event)) {
      return {};
    }

    if (event !== undefined && spec.preToolEvents.has(event)) {
      const syntax = spec.resolveSyntax(input.tool_name, platform);
      if (syntax === undefined) return {};
      const session = spec.resolvePreToolSession(input);
      const toolInput = input.tool_input;
      if (
        session === undefined ||
        !isPlainRecord(toolInput) ||
        typeof toolInput.command !== "string"
      ) {
        return {};
      }
      const command = await services.associateShell({
        session,
        command: toolInput.command,
        syntax,
      });
      if (command === undefined) return {};
      const updatedInput = { ...toolInput, command };
      if (spec.cursorResponseShape) {
        return { updated_input: updatedInput };
      }
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          ...(spec.permissionDecision === undefined
            ? {}
            : { permissionDecision: spec.permissionDecision }),
          updatedInput,
        },
      };
    }

    throw new Error(`Lorelum ${spec.label} Hook received an unsupported event.`);
  }

  return {
    label: spec.label,
    async handle(payload, context) {
      const input = readPayload<NativeInput>(payload, spec.label, context.byteLength, log);
      const response = await respond(input);
      log?.debug("hook.response.rendered", { event: String(input.hook_event_name) });
      return response;
    },
    fallback: spec.fallback,
  };
}

const PRE_TOOL_BOTH = new Set(["PreToolUse", "preToolUse"]);
const POST_TOOL_BOTH = new Set(["PostToolUse", "postToolUse"]);
const SUBAGENT_BOTH = new Set(["SubagentStart", "subagentStart"]);
const NOOP_POST_AND_SUBAGENT = new Set([
  "PostToolUse",
  "postToolUse",
  "SubagentStart",
  "subagentStart",
]);

function standardSessionStart(hostKey: Exclude<HostKey, "agy" | "dsh" | "omp">) {
  return (input: NativeInput) => {
    const session = parseSessionRef(hostKey, input.session_id);
    return {
      session,
      updateEligible:
        session !== undefined && (input.source === "startup" || input.source === "resume"),
    };
  };
}

const HOST_SPECS: Readonly<Record<NativeHostSpec["hostKey"], NativeHostSpec>> = {
  claude: {
    hostKey: "claude",
    label: "Claude Code",
    sessionStartEvent: "SessionStart",
    preToolEvents: PRE_TOOL_BOTH,
    noopEvents: POST_TOOL_BOTH,
    subagentEvents: SUBAGENT_BOTH,
    compactHints: true,
    fallback: optionalEventFallback,
    resolveSessionStart: standardSessionStart("claude"),
    resolvePreToolSession: (input) => parseSessionRef("claude", input.session_id),
    // Claude's tool selects syntax even when Bash runs on Windows.
    resolveSyntax: (toolName) =>
      toolName === "Bash" ? "posix" : toolName === "PowerShell" ? "powershell" : undefined,
  },
  codex: {
    hostKey: "codex",
    label: "Codex",
    sessionStartEvent: "SessionStart",
    preToolEvents: PRE_TOOL_BOTH,
    noopEvents: POST_TOOL_BOTH,
    subagentEvents: SUBAGENT_BOTH,
    compactHints: true,
    permissionDecision: "allow",
    fallback: optionalEventFallback,
    resolveSessionStart: standardSessionStart("codex"),
    resolvePreToolSession: (input) => parseSessionRef("codex", input.session_id),
    resolveSyntax: (toolName, platform) =>
      toolName !== "Bash"
        ? undefined
        : platform === "win32"
          ? "powershell"
          : platform === "darwin" || platform === "linux"
            ? "posix"
            : undefined,
  },
  cursor: {
    hostKey: "cursor",
    label: "Cursor",
    sessionStartEvent: "sessionStart",
    preToolEvents: PRE_TOOL_BOTH,
    noopEvents: NOOP_POST_AND_SUBAGENT,
    cursorResponseShape: true,
    fallback: optionalEventFallback,
    resolveSessionStart: (input) => {
      const session =
        parseSessionRef("cursor", input.session_id) ??
        parseSessionRef("cursor", input.conversation_id);
      return { session, updateEligible: session !== undefined };
    },
    resolvePreToolSession: (input) => {
      // A present string session_id wins even if it subsequently fails validation.
      const sessionId =
        typeof input.session_id === "string"
          ? input.session_id
          : typeof input.conversation_id === "string"
            ? input.conversation_id
            : undefined;
      return parseSessionRef("cursor", sessionId);
    },
    resolveSyntax: (toolName) => (toolName === "Shell" ? "posix" : undefined),
  },
  workbuddy: {
    hostKey: "workbuddy",
    label: "Workbuddy",
    sessionStartEvent: "SessionStart",
    preToolEvents: PRE_TOOL_BOTH,
    noopEvents: NOOP_POST_AND_SUBAGENT,
    compactHints: true,
    fallback: optionalEventFallback,
    resolveSessionStart: standardSessionStart("workbuddy"),
    resolvePreToolSession: (input) => parseSessionRef("workbuddy", input.session_id),
    resolveSyntax: (toolName) => (toolName === "Bash" ? "posix" : undefined),
  },
  zcode: {
    hostKey: "zcode",
    label: "Zcode",
    sessionStartEvent: "SessionStart",
    preToolEvents: new Set(["PreToolUse"]),
    noopEvents: new Set(),
    // Unlike the other native hosts, ZCode also continues on tool failures.
    fallback: () => ({ continue: true }),
    resolveSessionStart: standardSessionStart("zcode"),
    resolvePreToolSession: (input) => parseSessionRef("zcode", input.session_id),
    resolveSyntax: (toolName, platform) =>
      toolName === "Bash" && (platform === "darwin" || platform === "linux" || platform === "win32")
        ? "posix"
        : undefined,
  },
};

export function createNativeEndpoint(
  host: NativeHostSpec["hostKey"],
  services: NativeHookServices,
  platform: NodeJS.Platform,
  log?: Logger,
): HookEndpoint {
  return createNativeHostEndpoint(HOST_SPECS[host], services, platform, log);
}
