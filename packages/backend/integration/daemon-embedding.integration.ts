import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createBackendSupervisor } from "../src/runtime/supervisor";
import { createBackendClient, type BackendClient } from "../src/client/client";
import { readRecord } from "../src/runtime/runtime-state";
import { isSameProcess, type ProcessIdentity } from "../src/runtime/process-identity";
import { DEFAULT_BACKEND_SETTINGS } from "../src/config/model";
import { PROTOCOL_VERSION } from "../src/protocol/constants";
import { modelPathFromArgs } from "./support/native";
import {
  findChildProcessIdentity,
  suspendProcess,
  waitUntil,
  waitForProcessExit,
} from "./support/process";

const modelPath = modelPathFromArgs();
const compiledCli = process.argv[3] === undefined ? undefined : resolve(process.argv[3]);
const command =
  compiledCli === undefined
    ? [process.execPath, join(import.meta.dir, "daemon.ts")]
    : [compiledCli, "--internal-backend-serve"];
const settings = {
  ...DEFAULT_BACKEND_SETTINGS,
  startupTimeoutMs: 30_000,
  requestTimeoutMs: 100,
  shutdownTimeoutMs: 1_000,
};
// The HTTP client must allow cold model startup and must not race the server-side fault timeout.
const clientTimeoutMs = 35_000;
const buildIdentity =
  compiledCli === undefined ? "integration-build" : readCompiledBuildIdentity(compiledCli);
const home = await realpath(await mkdtemp(join(tmpdir(), "lore-model-daemon-")));
const runtimeDirectory = join(home, "runtime");
const logDirectory = join(home, "logs");
// The supervisor currently requires a port before launch. A bind conflict fails explicitly.
const reservation = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
const baseUrl = `http://127.0.0.1:${reservation.port}`;
await reservation.stop(true);

const supervisor = createBackendSupervisor({
  config: {
    runtimeDirectory,
    embedding: { modelPath },
    reranker: { enabled: false },
    settings,
  },
  command,
  buildIdentity,
  baseUrl,
  logDirectory,
});
let native: ProcessIdentity | undefined;
try {
  await supervisor.start();
  const daemon = await readRecord(runtimeDirectory);
  assert(daemon, "Started daemon must publish its runtime record");
  const client = createBackendClient({
    identity: daemon,
    secret: daemon.secret,
    baseUrl,
    timeoutMs: clientTimeoutMs,
  });
  await verifyResidentReuse(client);
  await verifyUnresponsiveNativeRecovery(client);
  await verifyNativeCrashRecovery(client);
  await verifyDaemonCrashRecovery(client, daemon);
  await verifyProtocolMismatchLifecycleRecovery();
  await verifyProtocolMismatchForceRecovery();
  console.log(
    JSON.stringify({
      scenario: "daemon-lifecycle",
      status: "passed",
      residentReuse: true,
      timeoutRecycled: true,
      crashRecovered: true,
      parentDeathRecycled: true,
      protocolMismatchRecovered: true,
      protocolMismatchForceRecovered: true,
      restartClean: true,
    }),
  );
} finally {
  try {
    await supervisor.stop();
  } finally {
    try {
      if (native && (await isSameProcess(native))) {
        process.kill(native.pid, "SIGKILL");
        await waitForProcessExit(native);
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }
}

function readCompiledBuildIdentity(cli: string): string {
  const version = JSON.parse(
    execFileSync(cli, ["--version", "--json"], { encoding: "utf8", timeout: clientTimeoutMs }),
  ) as { data?: { buildIdentity?: unknown } };
  const identity = version.data?.buildIdentity;
  assert(
    typeof identity === "string" && /^[a-f0-9]{64}$/.test(identity),
    "Expected CLI build identity",
  );
  return identity;
}

async function nativeIdentity(): Promise<ProcessIdentity> {
  const record = await readRecord(runtimeDirectory);
  assert(record, "Daemon runtime record must exist while model is loaded");
  const child = await findChildProcessIdentity(record.pid);
  assert(child, "Loaded model must have a running native child process");
  native = child;
  return native;
}
async function verifyResidentReuse(client: BackendClient) {
  await client.loadModel();
  const first = await nativeIdentity();
  // Document batches get a workload budget; only fault injection uses the short query budget.
  await client.embed("document", [
    "first",
    "second",
    "third",
    "fourth",
    "fifth",
    "sixth",
    "seventh",
    "eighth",
  ]);
  await client.embed("document", ["next", "native", "batch"]);
  assert.deepEqual(
    await nativeIdentity(),
    first,
    "Encoding requests must reuse the native process",
  );
}
async function verifyUnresponsiveNativeRecovery(client: BackendClient) {
  const blocked = await nativeIdentity();
  // A stopped process cannot answer: the timeout no longer depends on CPU speed or batch size.
  await suspendProcess(blocked.pid);
  await assert.rejects(
    client.embed(
      "query",
      Array.from({ length: 8 }, (_, index) => `blocked native request ${index}`),
    ),
    {
      code: "embedding.deadline-exceeded",
    },
  );
  await waitForProcessExit(blocked);
  assert.equal((await client.statusModel()).state, "failed", "Native timeout must fail the model");
  assert.equal(
    (await client.status()).state,
    "ready",
    "Native failure must leave control service usable",
  );
}
async function verifyNativeCrashRecovery(client: BackendClient) {
  await client.loadModel();
  const crashed = await nativeIdentity();
  process.kill(crashed.pid, "SIGKILL");
  await waitForProcessExit(crashed);
  await waitUntil(
    "model crash to be reported",
    async () => (await client.statusModel()).state === "failed",
  );
}
async function verifyDaemonCrashRecovery(client: BackendClient, daemon: ProcessIdentity) {
  assert.equal((await client.loadModel()).state, "ready", "Model must recover after native crash");
  const child = await nativeIdentity();
  process.kill(daemon.pid, "SIGKILL");
  await waitForProcessExit(daemon);
  await waitForProcessExit(child);
  assert.equal(
    (await supervisor.start()).model,
    "unloaded",
    "Restart must begin with an unloaded model",
  );
  await supervisor.stop();
  assert.equal(
    await readRecord(runtimeDirectory),
    undefined,
    "Stop must clear the owned runtime record",
  );
}

function oldProtocolSupervisor() {
  return createBackendSupervisor({
    config: {
      runtimeDirectory,
      embedding: { modelPath },
      reranker: { enabled: false },
      settings,
    },
    command,
    buildIdentity,
    baseUrl,
    logDirectory,
    protocolVersion: PROTOCOL_VERSION - 1,
  });
}

async function oldProtocolClient(): Promise<BackendClient> {
  const daemon = await readRecord(runtimeDirectory);
  assert(daemon, "Old-protocol daemon must publish its runtime record");
  return createBackendClient({
    identity: daemon,
    secret: daemon.secret,
    baseUrl,
    timeoutMs: clientTimeoutMs,
    protocolVersion: PROTOCOL_VERSION - 1,
  });
}

async function verifyProtocolMismatchLifecycleRecovery() {
  const old = oldProtocolSupervisor();
  await old.start();
  await (await oldProtocolClient()).loadModel();
  const daemon = await readRecord(runtimeDirectory);
  assert(daemon, "Old-protocol daemon must remain recorded while its model is loaded");
  const child = await nativeIdentity();
  await supervisor.stop();
  await waitForProcessExit(daemon);
  await waitForProcessExit(child);
  assert.equal(
    await readRecord(runtimeDirectory),
    undefined,
    "Verified graceful protocol-mismatch recovery must remove the ownership record",
  );
}

async function verifyProtocolMismatchForceRecovery() {
  const old = oldProtocolSupervisor();
  await old.start();
  await (await oldProtocolClient()).loadModel();
  const daemon = await readRecord(runtimeDirectory);
  assert(daemon, "Old-protocol daemon must remain recorded while its model is loaded");
  const child = await nativeIdentity();
  await suspendProcess(daemon.pid);
  await supervisor.stop();
  await waitForProcessExit(daemon);
  await waitForProcessExit(child);
  assert.equal(
    await readRecord(runtimeDirectory),
    undefined,
    "Verified forced protocol-mismatch recovery must remove the ownership record",
  );
}
