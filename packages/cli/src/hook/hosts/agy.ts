import type { Logger } from "@lorelum/log";
import { parseSessionRef } from "../../runtime/session-ref.js";
import type {
  AutoUpdatePoller,
  CatalogReader,
  HookEndpoint,
  ReadHintReader,
  ShellAssociator,
} from "../types.js";
import { readCatalogWithReadHints, readCatalogWithUpdateNotice } from "../services/catalog.js";
import type { AgyCompactTracker } from "./agy-compact-cursor.js";

interface AgySessionStartInput {
  readonly hookEventName: "SessionStart";
  readonly conversationId?: unknown;
  readonly rootConversationId?: unknown;
}

interface AgyPreInvocationInput {
  readonly hookEventName: "PreInvocation";
  readonly conversationId?: unknown;
  readonly rootConversationId?: unknown;
  readonly transcriptPath?: unknown;
}

interface AgyPreToolUseInput {
  readonly hookEventName: "PreToolUse";
  readonly conversationId?: unknown;
  readonly toolCall?: unknown;
}

type AgyInput = AgySessionStartInput | AgyPreInvocationInput | AgyPreToolUseInput;

interface AgySystemMessageStep {
  readonly systemMessage: {
    readonly systemMessage: string;
  };
}

type AgyResponse =
  | Record<string, never>
  | { readonly injectSteps: readonly AgySystemMessageStep[] }
  | {
      readonly decision: "allow";
      readonly overwrite?: { readonly CommandLine: string };
    };

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readAgyPayload(payload: unknown, byteLength: number, log?: Logger): AgyInput {
  if (!isRecord(payload)) {
    throw new Error("Lorelum Antigravity Hook input must be a JSON object.");
  }
  log?.debug("hook.payload.received", {
    byteLength,
    ...(typeof payload.hookEventName === "string" ? { hookEventName: payload.hookEventName } : {}),
  });
  return payload as unknown as AgyInput;
}

function systemMessageStep(text: string): AgySystemMessageStep {
  return { systemMessage: { systemMessage: text } };
}

/**
 * Antigravity native camelCase Hook ABI (`SessionStart`, `PreInvocation`, and `PreToolUse`).
 *
 * PreToolUse MUST always return `{ decision: "allow" }` on no-op or degraded
 * paths because Antigravity denies a tool call when PreToolUse returns `{}`.
 */
export function createAgyEndpoint(
  services: CatalogReader & { readonly autoUpdate: AutoUpdatePoller } & ShellAssociator &
    ReadHintReader & {
      readonly isSubagentCatalogEnabled: () => Promise<boolean>;
      readonly compactTracker?: AgyCompactTracker | undefined;
    },
  platform: NodeJS.Platform,
  log?: Logger,
): HookEndpoint {
  function isSubagentConversation(input: {
    readonly conversationId?: unknown;
    readonly rootConversationId?: unknown;
  }): boolean {
    return (
      typeof input.rootConversationId === "string" &&
      input.rootConversationId.length > 0 &&
      input.rootConversationId !== input.conversationId
    );
  }

  async function respond(input: AgyInput): Promise<AgyResponse> {
    switch (input.hookEventName) {
      case "SessionStart": {
        const isSubagent = isSubagentConversation(input);

        if (!isSubagent) {
          const mainSession = parseSessionRef("agy", input.conversationId);
          const context = await readCatalogWithUpdateNotice(services, mainSession !== undefined);
          return { injectSteps: [systemMessageStep(context)] };
        }

        const rootSession = parseSessionRef("agy", input.rootConversationId);
        const catalogPromise: Promise<
          | { readonly kind: "ok"; readonly text: string }
          | { readonly kind: "skip" }
          | { readonly kind: "error"; readonly error: unknown }
        > = services
          .isSubagentCatalogEnabled()
          .catch((error: unknown) => {
            log?.error("hook.agy.subagent-catalog-config-failed", {}, error);
            return false;
          })
          .then(async (includeCatalog) => {
            if (!includeCatalog) return { kind: "skip" as const };
            try {
              return { kind: "ok" as const, text: await services.readCatalog() };
            } catch (error) {
              return { kind: "error" as const, error };
            }
          });

        const hintsPromise =
          rootSession === undefined
            ? Promise.resolve(undefined)
            : services.readHintContext(rootSession).catch(() => undefined);

        const [catalogResult, hints] = await Promise.all([catalogPromise, hintsPromise]);

        const steps: AgySystemMessageStep[] = [];
        if (catalogResult.kind === "ok") {
          steps.push(systemMessageStep(catalogResult.text));
        } else if (catalogResult.kind === "error") {
          if (hints === undefined) {
            throw catalogResult.error;
          }
          log?.error("hook.agy.subagent-catalog-failed", {}, catalogResult.error);
        }
        if (hints !== undefined) {
          steps.push(systemMessageStep(hints));
        }
        return steps.length === 0 ? {} : { injectSteps: steps };
      }

      case "PreInvocation": {
        if (
          isSubagentConversation(input) ||
          services.compactTracker === undefined ||
          typeof input.transcriptPath !== "string" ||
          input.transcriptPath.length === 0
        ) {
          return {};
        }
        const mainSession = parseSessionRef("agy", input.conversationId);
        if (mainSession === undefined) {
          return {};
        }
        const check = await services.compactTracker.check(mainSession, input.transcriptPath);
        if (!check.needsRecovery || check.nextCursor === undefined) {
          return {};
        }
        const context = await readCatalogWithReadHints(services, mainSession);
        await services.compactTracker.commit(mainSession, check.nextCursor);
        return { injectSteps: [systemMessageStep(context)] };
      }

      case "PreToolUse": {
        const toolCall = input.toolCall;
        if (!isRecord(toolCall) || toolCall.name !== "run_command") {
          return { decision: "allow" };
        }
        const syntax =
          platform === "win32"
            ? "powershell"
            : platform === "darwin" || platform === "linux"
              ? "posix"
              : undefined;
        if (syntax === undefined) {
          return { decision: "allow" };
        }
        const session = parseSessionRef("agy", input.conversationId);
        const args = toolCall.args;
        if (session === undefined || !isRecord(args) || typeof args.CommandLine !== "string") {
          return { decision: "allow" };
        }
        const command = await services.associateShell({
          session,
          command: args.CommandLine,
          syntax,
        });
        return command === undefined
          ? { decision: "allow" }
          : { decision: "allow", overwrite: { CommandLine: command } };
      }

      default:
        throw new Error("Lorelum Antigravity Hook received an unsupported event.");
    }
  }

  return {
    label: "Antigravity",
    async handle(payload, context) {
      const input = readAgyPayload(payload, context.byteLength, log);
      const response = await respond(input);
      log?.debug("hook.response.rendered", { event: input.hookEventName });
      return response;
    },
    fallback(payload) {
      if (
        isRecord(payload) &&
        (payload.hookEventName === "SessionStart" || payload.hookEventName === "PreInvocation")
      ) {
        return {};
      }
      return { decision: "allow" };
    },
  };
}
