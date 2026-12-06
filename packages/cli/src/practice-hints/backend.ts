import type { BackendClient, BackendRequestOptions, ReadHint } from "@lorelum/backend/client";

import { sessionRefFromEnvironment } from "../runtime/session-ref.js";

const reportDeadlineMs = 350;

type HintClient = Pick<BackendClient, "recordSuccessfulGet" | "readRecentHints">;

async function defaultConnect(): Promise<HintClient> {
  const { createProcessBackendClient } = await import("../backend/process-client.js");
  return createProcessBackendClient();
}

async function optionalRequest<T>(
  connect: () => Promise<HintClient>,
  request: (client: HintClient, options: BackendRequestOptions) => Promise<T>,
  fallback: T,
  onError?: (error: unknown) => void,
): Promise<T> {
  const controller = new AbortController();
  const deadline = Date.now() + reportDeadlineMs;
  const timeout = setTimeout(() => controller.abort(), reportDeadlineMs);
  try {
    const aborted = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener("abort", () => reject(controller.signal.reason), {
        once: true,
      });
    });
    const operation = async () => {
      const client = await connect();
      controller.signal.throwIfAborted();
      return request(client, { deadline, signal: controller.signal });
    };
    return await Promise.race([operation(), aborted]);
  } catch (error) {
    onError?.(error);
    return fallback;
  } finally {
    clearTimeout(timeout);
  }
}

/** Optional hints never start the Backend or change the host command's result. */
export function createOptionalPracticeHints(
  connect: () => Promise<HintClient> = defaultConnect,
  diagnostics: { readonly onReadHintsError?: (error: unknown) => void } = {},
) {
  return {
    async recordSuccessfulGet(cwd: string, hint: ReadHint): Promise<void> {
      const session = sessionRefFromEnvironment();
      if (session === undefined) return;
      await optionalRequest(
        connect,
        (client, options) => client.recordSuccessfulGet(cwd, hint, session, options),
        undefined,
      );
    },
    async readRecentHints(hostKey: string, sessionId: string): Promise<readonly ReadHint[]> {
      return optionalRequest(
        connect,
        (client, options) => client.readRecentHints(hostKey, sessionId, options),
        [],
        diagnostics.onReadHintsError,
      );
    },
  };
}

export const defaultPracticeHints = createOptionalPracticeHints();
