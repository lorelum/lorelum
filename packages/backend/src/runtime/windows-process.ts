import { dlopen, ptr } from "bun:ffi";
import { BackendError } from "../protocol/errors";

const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const SYNCHRONIZE = 0x00100000;
const WAIT_OBJECT_0 = 0;
const WAIT_TIMEOUT = 258;

/**
 * kernel32 process-identity calls, resolved on first use. Importing this module must
 * stay inert on every platform; only windowsProcessStartTime under win32 opens the library.
 */
let kernel32Symbols: ReturnType<typeof loadKernel32Symbols> | undefined;

function loadKernel32Symbols() {
  return dlopen("kernel32.dll", {
    OpenProcess: {
      args: ["u32", "i32", "u32"],
      returns: "ptr",
    },
    GetProcessTimes: {
      args: ["ptr", "ptr", "ptr", "ptr", "ptr"],
      returns: "bool",
    },
    WaitForSingleObject: { args: ["ptr", "u32"], returns: "u32" },
    CloseHandle: { args: ["ptr"], returns: "bool" },
  }).symbols;
}

/**
 * Return a live process's creation time for PID reuse checks. Windows can retain a
 * terminated process object and its creation time while another handle is open.
 */
export function windowsProcessStartTime(pid: number): string | undefined {
  const symbols = (kernel32Symbols ??= loadKernel32Symbols());
  const handle = symbols.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, pid);
  if (handle === null) return undefined;
  try {
    const state = symbols.WaitForSingleObject(handle, 0);
    if (state === WAIT_OBJECT_0) return undefined;
    if (state !== WAIT_TIMEOUT) {
      throw new BackendError("backend.state-invalid", {
        cause: new Error(`WaitForSingleObject returned unexpected status ${state} for PID ${pid}`),
      });
    }
    const times = Buffer.alloc(32);
    const readable = symbols.GetProcessTimes(
      handle,
      ptr(times, 0),
      ptr(times, 8),
      ptr(times, 16),
      ptr(times, 24),
    );
    if (!readable) {
      throw new BackendError("backend.state-invalid", {
        cause: new Error(`GetProcessTimes failed for PID ${pid}`),
      });
    }
    return times.readBigUInt64LE(0).toString();
  } finally {
    symbols.CloseHandle(handle);
  }
}
