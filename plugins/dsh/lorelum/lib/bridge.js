// @ts-check
import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { posix, win32 } from "node:path";

export const BRIDGE_TIMEOUT_MS = 10_000;
const MAX_STDOUT_BYTES = 65_536;
const MAX_STDERR_BYTES = 4_096;

/**
 * @typedef {{ event: "catalog"; agentKind: "main" | "sub"; sessionId?: string; checkUpdates?: boolean }
 *   | { event: "read-hints"; sessionId: string }} BridgeRequest
 * @typedef {{ stdout: string; stderr?: string; code: number | null; signal?: NodeJS.Signals | null }} BridgeExecution
 * @typedef {(options: { cwd: string; signal: AbortSignal; request: BridgeRequest }) => Promise<BridgeExecution>} BridgeExecutor
 * @typedef {(command: string, args: string[], options: import("node:child_process").SpawnOptionsWithoutStdio)
 *   => import("node:child_process").ChildProcessWithoutNullStreams} Spawn
 * @typedef {(path: string) => boolean} IsFile
 */

/** @param {string} path */
function defaultIsFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** @param {string} path */
function defaultIsExecutableFile(path) {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve `lore` strictly from absolute PATH directories on POSIX platforms.
 * Rejects empty segments (which POSIX `execvp` treats as cwd) and relative entries so an
 * untrusted workspace cannot supply `./lore` to the unsandboxed host plugin process.
 *
 * @param {string | undefined} pathEnv
 * @param {IsFile} [isExecutable]
 * @returns {string | undefined}
 */
export function resolvePosixLoreBinary(pathEnv, isExecutable = defaultIsExecutableFile) {
  if (!pathEnv) return undefined;
  for (const rawEntry of pathEnv.split(":")) {
    // Reject empty entries and relative entries (e.g. `.`) so cwd can never shadow PATH.
    if (!rawEntry || !posix.isAbsolute(rawEntry)) continue;
    // Concatenate without `posix.join` so `..` components keep kernel symlink semantics (e.g. `/tmp/..`).
    const candidate = rawEntry.endsWith("/") ? `${rawEntry}lore` : `${rawEntry}/lore`;
    if (isExecutable(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Resolve `lore.exe` or `lore.cmd` strictly from absolute PATH directories on Windows.
 * Never relies on `cmd.exe`'s implicit current-directory search, which would allow a
 * malicious `lore.cmd` in an untrusted workspace to run inside the unsandboxed host process.
 * Also prefers `lore.exe` over `lore.cmd` in each directory so a prepended worktree build
 * (`dist/release/win32-x64/lore.exe`) is not shadowed by a later global `lore.cmd` shim.
 *
 * @param {string | undefined} pathEnv
 * @param {IsFile} [isFile]
 * @returns {{ kind: "exe" | "cmd"; path: string } | undefined}
 */
export function resolveWindowsLoreBinary(pathEnv, isFile = defaultIsFile) {
  if (!pathEnv) return undefined;
  for (const rawEntry of pathEnv.split(";")) {
    const dir = rawEntry.trim().replace(/^"(.*)"$/, "$1");
    // Reject empty entries and relative entries (e.g. `.`) so cwd can never shadow PATH.
    if (!dir || !win32.isAbsolute(dir)) continue;
    for (const [kind, file] of /** @type {const} */ ([
      ["exe", "lore.exe"],
      ["cmd", "lore.cmd"],
    ])) {
      const candidate = win32.join(dir, file);
      if (isFile(candidate)) return { kind, path: candidate };
    }
  }
  return undefined;
}

/**
 * Resolve the CLI invocation for this platform.
 * Returns `undefined` when no trusted `lore` binary exists on absolute PATH directories.
 * @param {NodeJS.Platform} platform
 * @param {{ systemRoot?: string; pathEnv?: string | undefined; isFile?: IsFile }} [options]
 */
export function bridgeCommand(platform, options = {}) {
  if (platform !== "win32") {
    const resolved = resolvePosixLoreBinary(options.pathEnv, options.isFile);
    if (!resolved) return undefined;
    return {
      command: resolved,
      args: ["hook", "dsh"],
      windowsVerbatimArguments: false,
      usesCmd: false,
    };
  }
  const resolved = resolveWindowsLoreBinary(options.pathEnv, options.isFile);
  if (!resolved) return undefined;
  if (resolved.kind === "exe") {
    return {
      command: resolved.path,
      args: ["hook", "dsh"],
      windowsVerbatimArguments: false,
      usesCmd: false,
    };
  }
  if (resolved.path.includes("\0") || /["\r\n]/.test(resolved.path)) return undefined;
  const systemRoot = options.systemRoot ?? "C:\\Windows";
  // With `/s /c`, cmd strips only the outermost pair of quotes, preserving spaces and `&` in the shim path.
  return {
    command: win32.join(systemRoot, "System32", "cmd.exe"),
    args: ["/d", "/s", "/c", `""${resolved.path}" hook dsh"`],
    windowsVerbatimArguments: true,
    usesCmd: true,
  };
}

/**
 * Narrow process seam for deterministic tests; no host runtime dependency.
 * @param {{
 *   spawn?: Spawn;
 *   platform?: NodeJS.Platform;
 *   systemRoot?: string;
 *   pathEnv?: string | undefined;
 *   isFile?: IsFile;
 *   timeoutMs?: number;
 * }} [options]
 * @returns {BridgeExecutor}
 */
export function createBridgeExecutor(options = {}) {
  /** @type {Spawn} */
  const launch = options.spawn ?? ((command, args, settings) => spawn(command, args, settings));
  const platform = options.platform ?? process.platform;
  const systemRoot = options.systemRoot ?? process.env.SystemRoot ?? "C:\\Windows";
  return ({ cwd, signal, request }) =>
    new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error("Lorelum bridge cancelled"));
        return;
      }
      const pathEnv = Object.hasOwn(options, "pathEnv") ? options.pathEnv : process.env.PATH;
      const command = bridgeCommand(platform, {
        systemRoot,
        pathEnv,
        ...(options.isFile ? { isFile: options.isFile } : {}),
      });
      if (!command) {
        reject(new Error("Lorelum CLI not found on PATH"));
        return;
      }
      /** @type {import("node:child_process").ChildProcessWithoutNullStreams} */
      let child;
      try {
        child = launch(command.command, command.args, {
          cwd,
          shell: false,
          windowsHide: true,
          windowsVerbatimArguments: command.windowsVerbatimArguments,
        });
      } catch (error) {
        reject(error);
        return;
      }
      let stdout = "";
      let stdoutBytes = 0;
      /** @type {Buffer[]} */
      const stderrChunks = [];
      let stderrBytes = 0;
      let settled = false;
      const terminate = () => {
        if (platform === "win32" && command.usesCmd && child.pid !== undefined) {
          // cmd owns the CLI child; kill the tree rather than leaving the shim's child alive.
          try {
            const killer = launch(
              win32.join(systemRoot, "System32", "taskkill.exe"),
              ["/PID", String(child.pid), "/T", "/F"],
              { shell: false, windowsHide: true },
            );
            killer.on("error", () => child.kill("SIGKILL"));
            killer.stdout.resume();
            killer.stderr.resume();
            killer.stdin.end();
            killer.unref();
          } catch {
            child.kill("SIGKILL");
          }
        } else {
          child.kill("SIGKILL");
        }
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
      };
      /** @param {Error} error */
      const fail = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        terminate();
        reject(error);
      };
      const cancel = () => fail(new Error("Lorelum bridge cancelled"));
      const timer = setTimeout(
        () => fail(new Error("Lorelum bridge timed out")),
        options.timeoutMs ?? BRIDGE_TIMEOUT_MS,
      );
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
      };
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (/** @type {string} */ chunk) => {
        if (settled) return;
        stdoutBytes += Buffer.byteLength(chunk, "utf8");
        if (stdoutBytes > MAX_STDOUT_BYTES) {
          fail(new Error("Lorelum bridge response exceeded the output budget"));
          return;
        }
        stdout += chunk;
      });
      child.stderr.on("data", (/** @type {Buffer | string} */ chunk) => {
        // Keep the head of stderr within the UTF-8 byte budget so firstStderrLine sees the
        // original diagnostic prefix and credential keys are never truncated away before redaction.
        if (settled || stderrBytes >= MAX_STDERR_BYTES) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
        const remaining = MAX_STDERR_BYTES - stderrBytes;
        const slice = buf.length <= remaining ? buf : buf.subarray(0, remaining);
        stderrChunks.push(slice);
        stderrBytes += slice.length;
      });
      child.on("error", fail);
      child.stdin.on("error", fail);
      child.stdout.on("error", fail);
      child.stderr.on("error", fail);
      child.on("close", (code, closeSignal) => {
        if (settled) return;
        settled = true;
        cleanup();
        const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
        resolve({
          stdout,
          ...(stderr.length > 0 ? { stderr } : {}),
          code,
          ...(closeSignal ? { signal: closeSignal } : {}),
        });
      });
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel();
      else child.stdin.end(`${JSON.stringify(request)}\n`);
    });
}

/**
 * One JSON object line is the entire bridge response; never forward CLI output or raw JSON
 * parse errors (which may echo stdout fragments) into host diagnostics.
 * @param {BridgeExecution} result
 * @returns {Record<string, unknown>}
 */
export function parseBridgeResponse(result) {
  if (result.code !== 0) {
    const detail = firstStderrLine(result.stderr);
    const exitInfo = result.signal ? `signal ${result.signal}` : `exit ${result.code ?? "null"}`;
    throw new Error(
      detail ? `CLI failed (${exitInfo}): ${detail}` : `CLI exited unsuccessfully (${exitInfo})`,
    );
  }
  const line = result.stdout.trim();
  if (line.includes("\n") || line.includes("\r")) throw new Error("Invalid bridge response");
  /** @type {unknown} */
  let response;
  try {
    response = JSON.parse(line);
  } catch {
    throw new Error("Invalid bridge response");
  }
  if (typeof response !== "object" || response === null || Array.isArray(response)) {
    throw new Error("Invalid bridge response");
  }
  return /** @type {Record<string, unknown>} */ (response);
}

/**
 * Redact common credential shapes before writing a diagnostic line to host logs.
 * @param {string} text
 */
export function redactDiagnosticText(text) {
  return text
    .replace(/\bauthorization\s*:\s*[^\r\n]+/gi, "Authorization: [redacted]")
    .replace(/\b(Bearer|Basic)\s+\S+/gi, "$1 [redacted]")
    .replace(/(https?:\/\/)[^/\s@]+@/gi, "$1[redacted]@")
    .replace(
      /("?[a-z0-9_.-]*(?:api[_-]?key|token|secret|password|authorization)"?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|\S+)/gi,
      "$1[redacted]",
    );
}

/** @param {string | undefined} stderr */
export function firstStderrLine(stderr) {
  const line = stderr
    ?.split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0);
  return line ? redactDiagnosticText(line).slice(0, 200) : undefined;
}
