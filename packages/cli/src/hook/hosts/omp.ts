import { sessionRefSchema } from "@lorelum/backend/client";
import type { Logger } from "@lorelum/log";
import { ompReminderDirectory } from "../../reminder/store.js";
import type {
  AutoUpdatePoller,
  CatalogReader,
  HookEndpoint,
  ReadHintReader,
  ShellAssociator,
  ShellSyntax,
} from "../types.js";

type OmpBridgeRequest =
  | {
      readonly event: "catalog";
      readonly agentKind?: "main" | "sub";
      readonly sessionId?: unknown;
      readonly checkUpdates?: unknown;
    }
  | {
      readonly event: "shell";
      readonly sessionId: string;
      readonly command: string;
      readonly syntax?: ShellSyntax;
    }
  | {
      readonly event: "read-hints" | "reminder-directory" | "read-reminder-directory";
      readonly sessionId: string;
    };

type OmpBridgeResponse = {
  readonly additionalContext?: string;
  readonly updateNotice?: string;
  readonly command?: string;
  readonly directory?: string;
};

function isOmpBridgeRequest(value: unknown): value is OmpBridgeRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const input = value as Record<string, unknown>;
  const keys = Object.keys(input);
  if (input.event === "catalog") {
    return (
      keys.every(
        (key) =>
          key === "event" || key === "agentKind" || key === "sessionId" || key === "checkUpdates",
      ) &&
      (!Object.hasOwn(input, "agentKind") ||
        input.agentKind === "main" ||
        input.agentKind === "sub")
    );
  }
  if (
    input.event !== "shell" &&
    input.event !== "read-hints" &&
    input.event !== "reminder-directory" &&
    input.event !== "read-reminder-directory"
  )
    return false;
  if (
    keys.some(
      (key) =>
        key !== "event" &&
        key !== "sessionId" &&
        (input.event !== "shell" || (key !== "command" && key !== "syntax")),
    ) ||
    (input.event === "shell" &&
      (typeof input.command !== "string" ||
        (Object.hasOwn(input, "syntax") &&
          input.syntax !== "posix" &&
          input.syntax !== "powershell" &&
          input.syntax !== "cmd" &&
          input.syntax !== "fish" &&
          input.syntax !== "unknown")))
  )
    return false;
  return sessionRefSchema.safeParse({ hostKey: "omp", sessionId: input.sessionId }).success;
}

/** The extension bridge retains its own request contract, not a native Hook payload. */
export function createOmpEndpoint(
  services: CatalogReader & { readonly autoUpdate: AutoUpdatePoller } & ShellAssociator &
    ReadHintReader & {
      isSubagentCatalogEnabled(): Promise<boolean>;
    },
  _platform: NodeJS.Platform,
  log?: Logger,
): HookEndpoint {
  return {
    label: "omp",
    async handle(payload, { byteLength }): Promise<OmpBridgeResponse> {
      if (!isOmpBridgeRequest(payload)) {
        throw new Error(
          "Lorelum omp Hook input must be a valid catalog, shell, read-hints, reminder-directory, or read-reminder-directory request.",
        );
      }
      log?.debug("hook.payload.received", { byteLength, event: payload.event });
      let response: OmpBridgeResponse = {};
      switch (payload.event) {
        case "reminder-directory":
        case "read-reminder-directory":
          return {
            directory: await ompReminderDirectory(
              { hostKey: "omp", sessionId: payload.sessionId },
              payload.event === "reminder-directory" ? "write" : "read",
            ),
          };
        case "catalog":
          if (payload.agentKind !== "sub" || (await services.isSubagentCatalogEnabled())) {
            response = { additionalContext: await services.readCatalog() };
            const session = sessionRefSchema.safeParse({
              hostKey: "omp",
              sessionId: payload.sessionId,
            });
            if (payload.agentKind === "main" && payload.checkUpdates === true && session.success) {
              try {
                const updateNotice = await services.autoUpdate.poll(true);
                if (updateNotice) response = { ...response, updateNotice };
              } catch {
                // Update discovery cannot degrade the ordinary Catalog bridge.
              }
            }
          }
          break;
        case "shell": {
          const command = await services.associateShell({
            session: { hostKey: "omp", sessionId: payload.sessionId },
            command: payload.command,
            syntax: payload.syntax ?? "posix",
          });
          if (command !== undefined) response = { command };
          break;
        }
        case "read-hints": {
          const additionalContext = await services.readHintContext({
            hostKey: "omp",
            sessionId: payload.sessionId,
          });
          if (additionalContext !== undefined) response = { additionalContext };
          break;
        }
      }
      log?.debug("hook.response.rendered", { event: payload.event });
      return response;
    },
    fallback: () => ({}),
  };
}
