import {
  defaultLogDirectory,
  loadConfig,
  resolveLoggingSettings,
  resolveLorelumPaths,
  type ConfigDocument,
  type ConfigReader,
  type ConfigFailure,
} from "@lorelum/config";
import {
  createLogger,
  FanoutLogSink,
  FilteredLogEmitter,
  JsonlFileSink,
  pruneManagedLogs,
  SinkLogEmitter,
  type JsonlFileSinkFailure,
  type Logger as LocalLogger,
  type LogEmitter,
  type TraceId,
} from "@lorelum/log";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join, resolve } from "node:path";

import { CliStderrLogSink } from "../runtime/diagnostics.js";
import { Logger } from "../runtime/logger.js";
import type { SessionRef } from "../runtime/session-ref.js";
import { isSameDocumentFailure, loggingFallbackNotice } from "./config-fallback.js";

export interface ProcessLogRuntime {
  readonly logger: Logger;
  readonly log: LocalLogger;
  readonly diagnostics: LogEmitter;
  readonly logDirectory: string;
  readonly readConfig: ConfigReader;
  flush(options?: { readonly terminalConfigFailure?: ConfigFailure | undefined }): Promise<void>;
}

const PRUNE_INTERVAL_MS = 60 * 60 * 1_000;
const PRUNE_SENTINEL = ".pruned";

function daySegment(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/**
 * Bound invocations (Host Hooks and CLI commands running inside a Host session)
 * share `sessions/<host>/<sessionId>.jsonl` for end-to-end conversation tracing;
 * unbound CLI and sessionless Hooks fall back to daily files.
 */
export function resolveManagedLogFile(
  root: string,
  source: "cli" | "hook",
  session?: SessionRef,
  host?: string,
  now?: Date,
): string {
  if (session !== undefined) {
    return join(root, "sessions", session.hostKey, `${session.sessionId}.jsonl`);
  }
  return source === "hook"
    ? join(root, "hooks", host ?? "unknown", `${daySegment(now)}.jsonl`)
    : join(root, "cli", `${daySegment(now)}.jsonl`);
}

async function maybePruneManagedLogs(rootDirectory: string): Promise<void> {
  const sentinel = join(rootDirectory, PRUNE_SENTINEL);
  const now = Date.now();
  const existing = await lstat(sentinel).catch(() => undefined);
  if (existing !== undefined) {
    // Never follow or touch a symlink, directory, or foreign file at the sentinel path.
    if (existing.isSymbolicLink() || !existing.isFile() || existing.nlink > 1) return;
    if (process.platform !== "win32" && existing.uid !== process.getuid?.()) return;
    if (now - existing.mtimeMs < PRUNE_INTERVAL_MS) return;
  }
  const timestamp = new Date(now);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(
      sentinel,
      constants.O_WRONLY | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    const info = await handle.stat();
    if (!info.isFile() || info.nlink > 1) return;
    if (process.platform !== "win32" && info.uid !== process.getuid?.()) return;
    await handle.utimes(timestamp, timestamp);
  } catch {
    return;
  } finally {
    await handle?.close().catch(() => undefined);
  }
  await pruneManagedLogs({ rootDirectory }).catch(() => undefined);
}

/**
 * One stderr line for a run whose diagnostic records were not persisted. It
 * states the known failure category only; business results, error codes, and
 * exit codes are untouched. A foreign-owned Lorelum root gets the focused
 * (non-recursive) ownership fix instead of a generic category.
 */
export function sinkFailureNotice(failure: JsonlFileSinkFailure, trustedDirectory: string): string {
  if (failure.category === "foreign-owner" && resolve(failure.path) === resolve(trustedDirectory)) {
    return `lorelum: diagnostic logs for this run were not saved: ${failure.path} is owned by another user. If lore ran with sudo, restore ownership with: sudo chown "$(id -u):$(id -g)" ${failure.path}`;
  }
  const detail = failure.detail === undefined ? "" : `: ${failure.detail}`;
  return `lorelum: diagnostic logs for this run were not saved (${failure.category} at ${failure.path}${detail})`;
}

/** Builds a persistent process-owned logger without changing stderr presentation semantics. */
export async function createProcessLogRuntime(
  stderr: { write(message: string): void },
  traceId: TraceId,
  options: {
    readonly debug: boolean;
    readonly source?: "cli" | "hook";
    readonly host?: string;
    readonly session?: SessionRef;
    readonly rootDirectory?: string;
    readonly persist?: boolean;
    readonly readConfig?: ConfigReader;
  } = {
    debug: false,
  },
): Promise<ProcessLogRuntime> {
  const source = options.source ?? "cli";
  let document: Promise<ConfigDocument> | undefined;
  const readConfig: ConfigReader = options.readConfig ?? (() => (document ??= loadConfig()));
  const logging = await resolveLoggingSettings({ debug: options.debug, readConfig });
  const level = logging.effectiveLevel;
  const rootDirectory = options.rootDirectory ?? defaultLogDirectory();
  const trustedDirectory =
    options.rootDirectory === undefined ? resolveLorelumPaths().rootDirectory : rootDirectory;
  const fileSink =
    options.persist === false
      ? undefined
      : new JsonlFileSink(
          resolveManagedLogFile(rootDirectory, source, options.session, options.host),
          rootDirectory,
          trustedDirectory,
        );
  const stderrLogger = new Logger(stderr);
  const diagnostics = new FilteredLogEmitter(
    level,
    new SinkLogEmitter(
      new FanoutLogSink([
        ...(fileSink === undefined ? [] : [fileSink]),
        new CliStderrLogSink(stderrLogger),
      ]),
    ),
  );
  const log = createLogger({
    source: source === "hook" ? `hook.${options.host ?? "unknown"}` : "cli",
    level,
    context: {
      traceId,
      ...(options.session === undefined ? {} : { sessionId: options.session.sessionId }),
    },
    sinks: fileSink === undefined ? [] : [fileSink],
  });
  if (logging.kind === "fallback") {
    log.warn("logging.level-fallback", {
      cause: logging.cause.kind,
      ...(logging.cause.kind === "config" && logging.cause.error.failure !== undefined
        ? { failure: logging.cause.error.failure }
        : {}),
      fallbackLevel: logging.fallbackLevel,
      effectiveLevel: logging.effectiveLevel,
    });
  }
  let flushed = false;
  return {
    logger: stderrLogger,
    log,
    diagnostics,
    logDirectory: rootDirectory,
    readConfig,
    flush: async (flushOptions = {}) => {
      await fileSink?.close();
      if (flushed) return;
      flushed = true;
      const fallbackFailure =
        logging.kind === "fallback" && logging.cause.kind === "config"
          ? logging.cause.error.failure
          : undefined;
      if (
        logging.kind === "fallback" &&
        !isSameDocumentFailure(fallbackFailure, flushOptions.terminalConfigFailure)
      ) {
        try {
          stderr.write(`${loggingFallbackNotice(logging)}\n`);
        } catch {
          // Diagnostic presentation must not change an already-determined business result.
        }
      }
      const failure = fileSink?.failure;
      if (failure !== undefined) {
        stderr.write(`${sinkFailureNotice(failure, trustedDirectory)}\n`);
      } else if (fileSink !== undefined) {
        await maybePruneManagedLogs(rootDirectory);
      }
    },
  };
}
