import { parseSessionRef, type HostKey } from "../../runtime/session-ref.js";
import type { AutoUpdatePoller, CatalogReader, ReadHintReader } from "../types.js";

/** Catalog and read-hint requests shared by in-process extension bridges (omp, dsh). */
export type ExtensionCatalogRequest = {
  readonly event: "catalog";
  readonly agentKind?: "main" | "sub";
  readonly sessionId?: unknown;
  readonly checkUpdates?: unknown;
};

export type ExtensionContextResponse = {
  readonly additionalContext?: string;
  readonly updateNotice?: string;
};

export type ExtensionContextServices = CatalogReader &
  ReadHintReader & {
    readonly autoUpdate: AutoUpdatePoller;
    isSubagentCatalogEnabled(): Promise<boolean>;
  };

export function isExtensionCatalogRequest(
  input: Readonly<Record<string, unknown>>,
): input is ExtensionCatalogRequest {
  return (
    input.event === "catalog" &&
    Object.keys(input).every(
      (key) =>
        key === "event" || key === "agentKind" || key === "sessionId" || key === "checkUpdates",
    ) &&
    (!Object.hasOwn(input, "agentKind") || input.agentKind === "main" || input.agentKind === "sub")
  );
}

/** A disabled subagent Catalog is a normal `{}` and never reads the Store. */
export async function extensionCatalogResponse(
  services: ExtensionContextServices,
  hostKey: HostKey,
  request: ExtensionCatalogRequest,
): Promise<ExtensionContextResponse> {
  if (request.agentKind === "sub" && !(await services.isSubagentCatalogEnabled())) return {};
  const additionalContext = await services.readCatalog();
  const session = parseSessionRef(hostKey, request.sessionId);
  const updateNotice =
    request.agentKind === "main" && request.checkUpdates === true && session !== undefined
      ? await services.autoUpdate.poll(true).catch(() => undefined)
      : undefined;
  return updateNotice ? { additionalContext, updateNotice } : { additionalContext };
}

export async function extensionReadHintsResponse(
  services: ExtensionContextServices,
  hostKey: HostKey,
  sessionId: string,
): Promise<ExtensionContextResponse> {
  const additionalContext = await services.readHintContext({ hostKey, sessionId });
  return additionalContext === undefined ? {} : { additionalContext };
}
