import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { platformEnvironment } from "../config/launch";
import { BackendError } from "../protocol/errors";

const execute = promisify(execFile);

export interface ProcessIdentity {
  readonly pid: number;
  readonly startedAt: string;
}

function isMissingProcessError(error: unknown): boolean {
  if (error === null || typeof error !== "object" || !("code" in error)) return false;
  return error.code === "ESRCH" || error.code === "ENOENT";
}

let linuxBootIdPromise: Promise<string> | undefined;

function getLinuxBootId(): Promise<string> {
  linuxBootIdPromise ??= readFile("/proc/sys/kernel/random/boot_id", "utf8")
    .then((value) => value.trim())
    .catch(() => "unknown");
  return linuxBootIdPromise;
}

async function linuxProcessIdentity(pid: number): Promise<ProcessIdentity | undefined> {
  try {
    const [stat, bootId] = await Promise.all([
      readFile(`/proc/${pid}/stat`, "utf8"),
      getLinuxBootId(),
    ]);
    // Field 2 (comm) is enclosed in parentheses and may contain spaces or ')';
    // parse after the last ')' so fields[0] is state (field 3) and fields[19] is starttime (field 22).
    const closeParen = stat.lastIndexOf(")");
    if (closeParen === -1) {
      throw new BackendError("backend.state-invalid", {
        cause: new Error(`Malformed /proc/${pid}/stat output`),
      });
    }
    const fields = stat.slice(closeParen + 2).split(" ");
    const state = fields[0];
    const startTicks = fields[19];
    if (!state || !startTicks || !/^\d+$/.test(startTicks)) {
      throw new BackendError("backend.state-invalid", {
        cause: new Error(`Unexpected /proc/${pid}/stat fields for PID ${pid}`),
      });
    }
    if (state === "Z" || state === "X") return undefined;
    return { pid, startedAt: `proc:${bootId}:${startTicks}` };
  } catch (error) {
    if (isMissingProcessError(error)) return undefined;
    if (error instanceof BackendError) throw error;
    throw new BackendError("backend.state-invalid", { cause: error });
  }
}

export async function processIdentity(pid: number): Promise<ProcessIdentity | undefined> {
  if (process.platform === "win32") {
    // Loaded lazily so POSIX hosts never resolve kernel32.
    const { windowsProcessStartTime } = await import("./windows-process");
    const startedAt = windowsProcessStartTime(pid);
    return startedAt === undefined ? undefined : { pid, startedAt };
  }
  if (process.platform === "linux") {
    return linuxProcessIdentity(pid);
  }
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (isMissingProcessError(error)) return undefined;
    throw new BackendError("backend.state-invalid", { cause: error });
  }
  try {
    const { stdout } = await execute("ps", ["-o", "lstart=", "-o", "stat=", "-p", String(pid)], {
      timeout: 2_000,
      env: { ...platformEnvironment(), LC_ALL: "C" },
    });
    const line = stdout.trim();
    const status = line.split(/\s+/).at(-1);
    const startedAt = status === undefined ? "" : line.slice(0, -status.length).trim();
    if (!startedAt || !status) {
      throw new BackendError("backend.state-invalid", {
        cause: new Error(
          `ps returned unexpected process identity output for PID ${pid}: ${JSON.stringify(line)}`,
        ),
      });
    }
    // A zombie still answers signal 0 but has already exited and cannot own Backend work.
    if (status.startsWith("Z")) return undefined;
    return { pid, startedAt };
  } catch (error) {
    try {
      process.kill(pid, 0);
    } catch (probe) {
      if (isMissingProcessError(probe)) return undefined;
    }
    throw new BackendError("backend.state-invalid", { cause: error });
  }
}

export async function isSameProcess(expected: ProcessIdentity): Promise<boolean> {
  const actual = await processIdentity(expected.pid);
  return actual !== undefined && actual.startedAt === expected.startedAt;
}
