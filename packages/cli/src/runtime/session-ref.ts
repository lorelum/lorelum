export const HOST_KEYS = [
  "agy",
  "claude",
  "codex",
  "cursor",
  "dsh",
  "workbuddy",
  "zcode",
  "omp",
] as const;

export type HostKey = (typeof HOST_KEYS)[number];

const HOST_KEY_SET: ReadonlySet<string> = new Set(HOST_KEYS);

// Reject lone UTF-16 surrogates without allocating a round-trip Buffer.
const loneSurrogatePattern =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export interface SessionRef {
  readonly hostKey: HostKey;
  readonly sessionId: string;
}

export function isHostKey(value: unknown): value is HostKey {
  return typeof value === "string" && HOST_KEY_SET.has(value);
}

/** Matches Backend's `sessionIdSchema`: valid UTF-8, <= 120 bytes, single safe path component. */
export function isValidSessionId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    Buffer.byteLength(value, "utf8") <= 120 &&
    !loneSurrogatePattern.test(value) &&
    value !== "." &&
    value !== ".." &&
    !/[\\/]/.test(value) &&
    !value.includes("\0")
  );
}

export function parseSessionRef(hostKey: unknown, sessionId: unknown): SessionRef | undefined {
  return isHostKey(hostKey) && isValidSessionId(sessionId) ? { hostKey, sessionId } : undefined;
}

/**
 * Explicit Lorelum identity wins. DeepSeek Harness forbids tool-input rewriting but exports the
 * calling session into every shell tool process, so its own variables are the dsh association path.
 */
export function sessionRefFromEnvironment(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): SessionRef | undefined {
  return (
    parseSessionRef(environment.LORELUM_HOST_KEY, environment.LORELUM_HOST_SESSION_ID) ??
    (environment.DSH_SHELL === "1" ? parseSessionRef("dsh", environment.DSH_SESSION_ID) : undefined)
  );
}
