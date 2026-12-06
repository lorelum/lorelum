/* eslint-disable no-await-in-loop -- Paginated GitHub Releases pages are fetched sequentially via Link headers. */
import { normalizeVersion, type Release, type UpdateChannel } from "./version-catalog.js";

const apiUrl = "https://api.github.com/repos/lorelum/lorelum/releases?per_page=100";
const officialNotes = /^https:\/\/github\.com\/lorelum\/lorelum\/releases\/tag\/[^/?#]+$/;
const GITHUB_API_ORIGIN = "https://api.github.com";

export type ReleaseCheckFailureKind = "rate-limited" | "http" | "network" | "invalid-response";

export interface ReleaseCheckErrorDetails {
  readonly status?: number;
  readonly resetAt?: string;
  readonly retryAfterSeconds?: number;
}

export class ReleaseCheckError extends Error {
  constructor(
    readonly kind: ReleaseCheckFailureKind,
    message: string,
    readonly details: ReleaseCheckErrorDetails = {},
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ReleaseCheckError";
  }
}

function parseRetrySeconds(headers: Headers): { resetAt?: string; retryAfterSeconds?: number } {
  const retryAfter = Number(headers.get("retry-after"));
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return {
      retryAfterSeconds: Math.ceil(retryAfter),
      resetAt: new Date(Date.now() + Math.ceil(retryAfter) * 1000).toISOString(),
    };
  }
  const resetEpoch = Number(headers.get("x-ratelimit-reset"));
  if (Number.isFinite(resetEpoch) && resetEpoch > 0) {
    const resetMs = resetEpoch * 1000;
    const remaining = Math.max(0, Math.ceil((resetMs - Date.now()) / 1000));
    return {
      resetAt: new Date(resetMs).toISOString(),
      ...(remaining > 0 ? { retryAfterSeconds: remaining } : {}),
    };
  }
  return {};
}

function defaultGitHubToken(): string | undefined {
  const token = process.env.GITHUB_TOKEN?.trim() || process.env.GH_TOKEN?.trim();
  return token && /^[^\r\n\s]+$/.test(token) ? token : undefined;
}

/** An incomplete page is a failed check, never an empty or partial catalog. */
const MAX_RELEASE_PAGES = 3;

export async function listReleases(
  channel: UpdateChannel,
  target: string,
  request: (url: string, init: RequestInit) => Promise<Response> = fetch,
  firstPage = apiUrl,
  options: { readonly signal?: AbortSignal; readonly token?: string } = {},
): Promise<readonly Release[]> {
  const candidates: Release[] = [];
  let next: string | undefined = firstPage;
  const seen = new Set<string>();
  const firstOrigin = new URL(firstPage).origin;
  let authToken = options.token ?? (request === fetch ? defaultGitHubToken() : undefined);
  while (next !== undefined && seen.size < MAX_RELEASE_PAGES) {
    options.signal?.throwIfAborted();
    if (seen.has(next)) {
      throw new ReleaseCheckError("invalid-response", "release pagination cycle");
    }
    seen.add(next);
    const signal = options.signal ?? AbortSignal.timeout(10_000);
    const useAuth = authToken !== undefined && new URL(next).origin === GITHUB_API_ORIGIN;
    const baseHeaders: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "User-Agent": "lorelum-cli",
    };
    let response: Response;
    try {
      response = await awaitWithAbort(
        () =>
          request(next!, {
            headers: useAuth
              ? { ...baseHeaders, Authorization: `Bearer ${authToken}` }
              : baseHeaders,
            signal,
          }),
        signal,
      );
      // A stale env token should not break public release checks; fall back once anonymously.
      if (useAuth && response.status === 401) {
        await response.body?.cancel().catch(() => undefined);
        authToken = undefined;
        response = await awaitWithAbort(
          () => request(next!, { headers: baseHeaders, signal }),
          signal,
        );
      }
    } catch (error) {
      if (options.signal?.aborted) throw error;
      throw new ReleaseCheckError("network", "release request failed", {}, { cause: error });
    }
    if (!response.ok) {
      const rateLimited =
        response.status === 429 ||
        (response.status === 403 &&
          (response.headers.get("x-ratelimit-remaining") === "0" ||
            response.headers.has("retry-after")));
      const timing = parseRetrySeconds(response.headers);
      await response.body?.cancel().catch(() => undefined);
      if (rateLimited) {
        throw new ReleaseCheckError(
          "rate-limited",
          `GitHub Releases API rate limit exceeded (HTTP ${response.status})`,
          { status: response.status, ...timing },
        );
      }
      throw new ReleaseCheckError("http", `release service returned HTTP ${response.status}`, {
        status: response.status,
        ...timing,
      });
    }
    let body: unknown;
    try {
      body = await awaitWithAbort(() => response.json(), signal);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      throw new ReleaseCheckError("invalid-response", "invalid release JSON", {}, { cause: error });
    }
    if (!Array.isArray(body)) {
      throw new ReleaseCheckError("invalid-response", "invalid release list");
    }
    for (const item of body) {
      if (!validRelease(item)) {
        throw new ReleaseCheckError("invalid-response", "invalid release metadata");
      }
      if (item.draft) continue;
      const version = normalizeVersion(item.tag_name);
      if (version === undefined) continue;
      const prerelease = version.split("+")[0]!.includes("-");
      if (prerelease !== item.prerelease || (channel === "stable" && prerelease)) continue;
      const archive = `lore-${version}-${target}.${target === "win32-x64" ? "zip" : "tar.gz"}`;
      const assetNames = item.assets.map((asset) => asset.name);
      if (!assetNames.includes(archive) || !assetNames.includes("SHA256SUMS")) continue;
      if (!officialNotes.test(item.html_url)) {
        throw new ReleaseCheckError("invalid-response", "invalid release notes URL");
      }
      candidates.push({ version, notesUrl: item.html_url });
    }
    const link: string | null = response.headers.get("link");
    const nextPart = link
      ?.split(",")
      .map((part) => part.trim())
      .find((part) => /rel="?next"?/.test(part));
    const match = nextPart?.match(/^<([^>]+)>;\s*rel="next"$/);
    if (nextPart !== undefined && !match) {
      throw new ReleaseCheckError("invalid-response", "invalid release pagination link");
    }
    next = match?.[1];
    if (next !== undefined) {
      let nextOrigin: string;
      try {
        nextOrigin = new URL(next).origin;
      } catch (error) {
        throw new ReleaseCheckError(
          "invalid-response",
          "invalid release pagination URL",
          {},
          {
            cause: error,
          },
        );
      }
      if (nextOrigin !== firstOrigin) {
        throw new ReleaseCheckError("invalid-response", "invalid release pagination URL");
      }
    }
  }
  options.signal?.throwIfAborted();
  if (next !== undefined && candidates.length === 0) {
    throw new ReleaseCheckError("invalid-response", "release list exceeded pagination limit");
  }
  return candidates;
}

async function awaitWithAbort<T>(
  operation: () => Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (signal === undefined) return operation();
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([Promise.resolve().then(operation), aborted]);
  } finally {
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

interface ReleaseMetadata {
  readonly tag_name: string;
  readonly draft: boolean;
  readonly prerelease: boolean;
  readonly html_url: string;
  readonly assets: readonly { readonly name: string }[];
}

function validRelease(value: unknown): value is ReleaseMetadata {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.tag_name === "string" &&
    typeof item.draft === "boolean" &&
    typeof item.prerelease === "boolean" &&
    typeof item.html_url === "string" &&
    Array.isArray(item.assets) &&
    item.assets.every(
      (asset: unknown) =>
        asset !== null &&
        typeof asset === "object" &&
        !Array.isArray(asset) &&
        typeof (asset as Record<string, unknown>).name === "string",
    )
  );
}
