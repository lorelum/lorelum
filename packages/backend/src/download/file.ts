/* eslint-disable no-await-in-loop -- Retries and redirects execute sequentially. */
import { open, stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

export interface DownloadProgress {
  downloadedBytes: number;
  totalBytes: number;
  attempt: number;
}

export interface DownloadOptions {
  url: string;
  destination: string;
  bytes: number;
  signal: AbortSignal;
  connectTimeoutSeconds: number;
  stallTimeoutSeconds: number;
  maxAttempts: number;
  onProgress: (progress: DownloadProgress) => void;
}

export class DownloadError extends Error {
  constructor(
    readonly reason: string,
    options?: ErrorOptions,
  ) {
    super(`download failed: ${reason}`, options);
    this.name = "DownloadError";
  }
}

/** @internal Plain HTTP is allowed only for local transport tests. */
export interface DownloadTestingOptions {
  readonly protocols?: "=http,https";
  readonly progressIntervalMs?: number;
}

const MAX_REDIRECTS = 10;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const TRANSIENT_CODES = new Set([
  "ETIMEDOUT",
  "ECONNRESET",
  "ECONNREFUSED",
  "EPIPE",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ERR_STREAM_PREMATURE_CLOSE",
  "ConnectionRefused",
  "FailedToOpenSocket",
  "ConnectionClosed",
]);

export async function downloadFile(
  options: DownloadOptions,
  testing: DownloadTestingOptions = {},
): Promise<void> {
  validateOptions(options);
  validateUrl(options.url, testing);
  for (let attempt = 1; attempt <= options.maxAttempts; attempt++) {
    if (options.signal.aborted) throw new DownloadError("cancelled");
    const offset = await fileSize(options.destination);
    if (offset > options.bytes) throw new DownloadError("too-large");
    options.onProgress({ downloadedBytes: offset, totalBytes: options.bytes, attempt });
    if (offset === options.bytes) return;
    try {
      await transfer(options, offset, attempt, testing);
      const downloadedBytes = await fileSize(options.destination);
      options.onProgress({ downloadedBytes, totalBytes: options.bytes, attempt });
      if (downloadedBytes !== options.bytes) throw new DownloadError("incomplete");
      return;
    } catch (error) {
      const failure = classifyFailure(error, options.signal);
      if (attempt === options.maxAttempts || !isRetryable(failure.reason)) throw failure;
      try {
        await delay(Math.min(250, attempt * 50), undefined, { signal: options.signal });
      } catch {
        throw new DownloadError("cancelled");
      }
    }
  }
}

async function fetchFollowingValidatedRedirects(
  initialUrl: string,
  offset: number,
  signal: AbortSignal,
  connectTimeoutMs: number,
  testing: DownloadTestingOptions,
): Promise<Response> {
  let currentUrl = initialUrl;
  const headers: Record<string, string> = {
    "accept-encoding": "identity",
    ...(offset > 0 ? { range: `bytes=${offset}-` } : {}),
  };
  for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
    const connectAbort = connectTimeoutMs > 0 ? new AbortController() : undefined;
    const timer =
      connectAbort === undefined
        ? undefined
        : setTimeout(() => connectAbort.abort(new DownloadError("network")), connectTimeoutMs);
    const requestSignal =
      connectAbort === undefined ? signal : AbortSignal.any([signal, connectAbort.signal]);
    let response: Response;
    try {
      response = await fetch(currentUrl, {
        method: "GET",
        headers,
        redirect: "manual",
        decompress: false,
        signal: requestSignal,
      } as RequestInit);
    } catch (error) {
      if (connectAbort?.signal.aborted && !signal.aborted) {
        throw new DownloadError("network", { cause: error });
      }
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    if (!REDIRECT_STATUSES.has(response.status)) return response;
    await response.body?.cancel().catch(() => undefined);
    const location = response.headers.get("location");
    if (!location) throw new DownloadError(`http-${response.status}`);
    if (hops === MAX_REDIRECTS) throw new DownloadError("transfer");
    const nextUrl = new URL(location, currentUrl).href;
    validateUrl(nextUrl, testing);
    currentUrl = nextUrl;
  }
  throw new DownloadError("transfer");
}

async function transfer(
  options: DownloadOptions,
  offset: number,
  attempt: number,
  testing: DownloadTestingOptions,
): Promise<void> {
  const stallMs = options.stallTimeoutSeconds * 1000;
  const transferAbort = new AbortController();
  const combinedSignal = AbortSignal.any([options.signal, transferAbort.signal]);
  let failure: DownloadError | undefined;
  let lastProgressAt = Date.now();
  let writtenBytes = offset;

  const stallCheckMs = Math.min(250, Math.max(25, Math.floor(stallMs / 4)));
  const watchdog = setInterval(() => {
    if (Date.now() - lastProgressAt >= stallMs) {
      failure = new DownloadError("stalled");
      transferAbort.abort(failure);
      void reader?.cancel(failure).catch(() => undefined);
    }
  }, stallCheckMs);

  const progressInterval = setInterval(() => {
    options.onProgress({ downloadedBytes: writtenBytes, totalBytes: options.bytes, attempt });
  }, testing.progressIntervalMs ?? 250);

  let response: Response | undefined;
  let reader: ReturnType<ReadableStream<Uint8Array>["getReader"]> | undefined;
  let file: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const connectMs = options.connectTimeoutSeconds * 1000;
    response = await fetchFollowingValidatedRedirects(
      options.url,
      offset,
      combinedSignal,
      connectMs < stallMs ? connectMs : 0,
      testing,
    );
    validateResponse(response, offset, options.bytes);
    if (!response.body) return;
    const activeReader = response.body.getReader();
    reader = activeReader;
    // Append never truncates retained bytes, including on rejected HTTP/Range responses.
    file = await open(options.destination, "a", 0o600);
    while (true) {
      if (options.signal.aborted) throw new DownloadError("cancelled");
      if (failure !== undefined) throw failure;
      const { done, value } = await activeReader.read();
      if (done) break;
      if (value.byteLength === 0) continue;
      if (options.signal.aborted) throw new DownloadError("cancelled");
      if (writtenBytes + value.byteLength > options.bytes) {
        failure = new DownloadError("too-large");
        transferAbort.abort(failure);
        throw failure;
      }
      await file.writeFile(value);
      writtenBytes += value.byteLength;
      lastProgressAt = Date.now();
    }
  } catch (error) {
    throw failure ?? error;
  } finally {
    clearInterval(watchdog);
    clearInterval(progressInterval);
    if (reader !== undefined) {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    } else if (response?.body) {
      await response.body.cancel().catch(() => undefined);
    }
    if (file !== undefined) {
      await file.close().catch(() => undefined);
    }
  }
}

function validateResponse(response: Response, offset: number, bytes: number): void {
  const status = response.status;
  if (offset > 0 && (status === 200 || status === 416))
    throw new DownloadError("range-unsupported");
  if (status !== 200 && status !== 206) throw new DownloadError(`http-${status}`);
  const encoding = response.headers.get("content-encoding");
  if (encoding && encoding !== "identity") throw new DownloadError("range-unsupported");
  const length = response.headers.get("content-length");
  if (length !== null && Number(length) > bytes - offset) throw new DownloadError("too-large");
  if (offset > 0 || status === 206) {
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(response.headers.get("content-range")));
    if (
      !range ||
      Number(range[1]) !== offset ||
      Number(range[2]) !== bytes - 1 ||
      Number(range[3]) !== bytes
    )
      throw new DownloadError("range-unsupported");
  }
}

function validateUrl(value: URL | string | undefined, testing: DownloadTestingOptions): void {
  try {
    const url = new URL(String(value));
    if (
      (url.protocol !== "https:" && !(testing.protocols && url.protocol === "http:")) ||
      url.username ||
      url.password ||
      url.hash
    )
      throw new Error("unsupported URL");
  } catch (error) {
    throw new DownloadError("invalid-url", { cause: error });
  }
}

function classifyFailure(error: unknown, signal: AbortSignal): DownloadError {
  if (signal.aborted) return new DownloadError("cancelled", { cause: error });
  if (error instanceof DownloadError) return error;
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    if (TRANSIENT_CODES.has(error.code)) return new DownloadError("network", { cause: error });
  }
  if (error instanceof TypeError) return new DownloadError("network", { cause: error });
  return new DownloadError("transfer", { cause: error });
}

function isRetryable(reason: string): boolean {
  return (
    ["network", "stalled", "incomplete", "http-408", "http-429"].includes(reason) ||
    /^http-5\d\d$/.test(reason)
  );
}

async function fileSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw new DownloadError("filesystem", { cause: error });
  }
}

function validateOptions(options: DownloadOptions): void {
  if (
    !options.destination ||
    !Number.isSafeInteger(options.bytes) ||
    options.bytes < 0 ||
    !Number.isFinite(options.connectTimeoutSeconds) ||
    options.connectTimeoutSeconds <= 0 ||
    !Number.isFinite(options.stallTimeoutSeconds) ||
    options.stallTimeoutSeconds <= 0 ||
    !Number.isSafeInteger(options.maxAttempts) ||
    options.maxAttempts < 1
  )
    throw new DownloadError("invalid-options");
}
