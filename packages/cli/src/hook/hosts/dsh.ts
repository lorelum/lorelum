import type { Logger } from "@lorelum/log";
import { isValidSessionId } from "../../runtime/session-ref.js";
import type { HookEndpoint } from "../types.js";
import {
  extensionCatalogResponse,
  extensionReadHintsResponse,
  isExtensionCatalogRequest,
  type ExtensionCatalogRequest,
  type ExtensionContextResponse,
  type ExtensionContextServices,
} from "./extension-bridge.js";

type DshBridgeRequest =
  | ExtensionCatalogRequest
  | { readonly event: "read-hints"; readonly sessionId: string };

function isDshBridgeRequest(value: unknown): value is DshBridgeRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const input = value as Record<string, unknown>;
  if (isExtensionCatalogRequest(input)) return true;
  return (
    input.event === "read-hints" &&
    Object.keys(input).every((key) => key === "event" || key === "sessionId") &&
    isValidSessionId(input.sessionId)
  );
}

/**
 * DeepSeek Harness plugins cannot rewrite tool input; shell association comes from the
 * host's own `DSH_SESSION_ID`, so this bridge serves only context requests.
 */
export function createDshEndpoint(services: ExtensionContextServices, log?: Logger): HookEndpoint {
  return {
    label: "dsh",
    async handle(payload, { byteLength }): Promise<ExtensionContextResponse> {
      if (!isDshBridgeRequest(payload)) {
        throw new Error("Lorelum dsh Hook input must be a valid catalog or read-hints request.");
      }
      log?.debug("hook.payload.received", { byteLength, event: payload.event });
      const response =
        payload.event === "catalog"
          ? await extensionCatalogResponse(services, "dsh", payload)
          : await extensionReadHintsResponse(services, "dsh", payload.sessionId);
      log?.debug("hook.response.rendered", { event: payload.event });
      return response;
    },
    fallback: () => ({}),
  };
}
