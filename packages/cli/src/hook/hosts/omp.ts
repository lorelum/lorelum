import type { Logger } from "@lorelum/log";
import { isValidSessionId } from "../../runtime/session-ref.js";
import { ompReminderDirectory } from "../../reminder/store.js";
import type { HookEndpoint, ShellAssociator, ShellSyntax } from "../types.js";
import {
  extensionCatalogResponse,
  extensionReadHintsResponse,
  isExtensionCatalogRequest,
  type ExtensionCatalogRequest,
  type ExtensionContextServices,
} from "./extension-bridge.js";

type OmpBridgeRequest =
  | ExtensionCatalogRequest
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
  if (isExtensionCatalogRequest(input)) return true;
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
  return isValidSessionId(input.sessionId);
}

/** The extension bridge retains its own request contract, not a native Hook payload. */
export function createOmpEndpoint(
  services: ExtensionContextServices & ShellAssociator,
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
          response = await extensionCatalogResponse(services, "omp", payload);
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
        case "read-hints":
          response = await extensionReadHintsResponse(services, "omp", payload.sessionId);
          break;
      }
      log?.debug("hook.response.rendered", { event: payload.event });
      return response;
    },
    fallback: () => ({}),
  };
}
