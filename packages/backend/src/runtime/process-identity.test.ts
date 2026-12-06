import { expect, test } from "bun:test";
import { spawn } from "node:child_process";

import { isSameProcess, processIdentity } from "./process-identity";

test("processIdentity tracks a live child and returns undefined after exit", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  let identity: Awaited<ReturnType<typeof processIdentity>>;
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    if (child.pid === undefined) throw new Error("Test child did not receive a PID.");
    identity = await processIdentity(child.pid);
    if (identity === undefined) throw new Error("Live test process must have a stable identity.");
    expect(await isSameProcess(identity)).toBe(true);
    expect(await isSameProcess({ ...identity, startedAt: `${identity.startedAt}-mismatch` })).toBe(
      false,
    );
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await new Promise<void>((resolve) => child.once("close", () => resolve()));
    }
  }
  expect(await isSameProcess(identity!)).toBe(false);
});
