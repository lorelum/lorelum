/* eslint-disable no-await-in-loop -- Process lifecycle polling must observe each preceding attempt before retrying. */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { join } from "node:path";

import {
  defaultRuntimeDirectory,
  resolveBackendSettings,
  resolveEmbeddingConfig,
  resolveProvidersConfig,
  resolveRerankerBinding,
  resolveRerankerConfig,
  daemonEnvironment,
  type BackendConfig,
} from "../config";
import { createBackendClient, type BackendClient } from "../client";
import { BACKEND_URL, PROTOCOL_VERSION } from "../protocol/constants";
import { BackendError } from "../protocol/errors";
import type { BackendStatus } from "../modules/backend/model";
import {
  grantTaskLease,
  initializeActivityRecord,
  releaseTaskLease,
  removeActivityRecord,
  renewTaskLease,
  withActivityLock,
  type LeaseGrant,
  type RuntimeActivityReason,
} from "./activity-state";
import { isSameProcess, processIdentity, type ProcessIdentity } from "./process-identity";
import { readRecord, removeRecord, writeRecord, type RuntimeRecord } from "./runtime-state";
import { withStartupLock } from "./startup-lock";

export interface BackendSupervisorOptions {
  readonly config?: BackendConfig;
  readonly buildIdentity: string;
  readonly command: readonly string[];
  /** Optional child display name for hosts that honor spawn argv0. */
  readonly daemonArgv0?: string;
  /** Internal test injection, never exposed as CLI flags or Store config. */
  readonly runtimeDirectory?: string;
  /** Internal lifecycle-test override; released CLIs retain the user-level log root. */
  readonly logDirectory?: string;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  /** Internal lifecycle-test injection; never exposed through CLI configuration. */
  readonly createClient?: (record: RuntimeRecord, deadline?: number) => BackendClient;
  /** Internal test override for exercising protocol-mismatch recovery; released CLIs always use PROTOCOL_VERSION. */
  readonly protocolVersion?: number;
}

export type BackendHandoffResult =
  | { readonly state: "stopped" }
  | {
      readonly state: "deferred";
      readonly reason: Exclude<RuntimeActivityReason, "idle">;
    };
export type BackendStartResult =
  | BackendStatus
  | Extract<BackendHandoffResult, { state: "deferred" }>;

export interface BackendSupervisor {
  start(): Promise<BackendStatus>;
  start(options: { readonly requireCurrentBuild: true }): Promise<BackendStartResult>;
  status(): Promise<BackendStatus>;
  /** Explicit operator action. It may stop a verified protocol-mismatched lifecycle. */
  stop(): Promise<BackendStatus>;
  /** Safe automatic handoff. It never signals an active or unverifiable lifecycle. */
  stopIfIdle(): Promise<BackendHandoffResult>;
  acquireTaskLease(ttlMs: number): Promise<LeaseGrant>;
  renewTaskLease(leaseId: string, ttlMs: number): Promise<LeaseGrant>;
  releaseTaskLease(leaseId: string): Promise<void>;
}

const stopped: BackendStatus = { state: "stopped", model: "unloaded" };
const FORCE_TERMINATION_WAIT_MS = 1_000;

export function createBackendSupervisor(options: BackendSupervisorOptions): BackendSupervisor {
  const directory =
    options.runtimeDirectory ?? options.config?.runtimeDirectory ?? defaultRuntimeDirectory();
  const logDirectory =
    options.logDirectory ??
    (options.runtimeDirectory === undefined ? undefined : join(directory, "logs"));
  const baseUrl = options.baseUrl ?? BACKEND_URL;
  const address = new URL(baseUrl);
  if (
    address.protocol !== "http:" ||
    address.hostname !== "127.0.0.1" ||
    address.username ||
    address.password ||
    address.pathname !== "/" ||
    address.search ||
    address.hash
  )
    throw new BackendError("backend.invalid-request");
  const settings = resolveBackendSettings(options.config?.settings);
  const embedding = resolveEmbeddingConfig(options.config?.embedding);
  const providers = resolveProvidersConfig(options.config?.providers);
  const reranker = resolveRerankerConfig(options.config?.reranker);
  const timeoutMs = options.timeoutMs ?? settings.startupTimeoutMs;
  const expectedProtocolVersion = options.protocolVersion ?? PROTOCOL_VERSION;
  const client = (record: RuntimeRecord, deadline?: number) =>
    options.createClient?.(record, deadline) ??
    createBackendClient({
      identity: record,
      secret: record.secret,
      baseUrl,
      timeoutMs: Math.max(
        1,
        Math.min(
          settings.requestTimeoutMs,
          deadline === undefined ? settings.requestTimeoutMs : deadline - Date.now(),
        ),
      ),
      ...(options.protocolVersion === undefined
        ? {}
        : { protocolVersion: options.protocolVersion }),
    });

  async function status(): Promise<BackendStatus> {
    const record = await readRecord(directory);
    if (record === undefined || !(await isSameProcess(record))) {
      if (await isListening(address)) throw new BackendError("backend.port-conflict");
      return stopped;
    }
    return client(record).status();
  }

  async function withVerifiedRecord<T>(run: (record: RuntimeRecord) => Promise<T>): Promise<T> {
    return withStartupLock(directory, timeoutMs, async () => {
      const record = await readRecord(directory);
      if (record === undefined || !(await isSameProcess(record))) {
        if (await isListening(address)) throw new BackendError("backend.port-conflict");
        throw new BackendError("backend.unavailable");
      }
      return run(record);
    });
  }

  return {
    status,
    start,
    async stop() {
      // Read-only stopped fast path: status/stop never create a runtime directory.
      if ((await readRecord(directory)) === undefined) return status();
      return withStartupLock(directory, timeoutMs, stopLocked);
    },
    async stopIfIdle() {
      if ((await readRecord(directory)) === undefined) return { state: "stopped" };
      return withStartupLock(directory, timeoutMs, () => stopIfIdleLocked());
    },
    acquireTaskLease: (ttlMs) =>
      withVerifiedRecord(async (record) => {
        const owner = await currentProcessIdentity();
        return withActivityLock(directory, timeoutMs, () =>
          grantTaskLease(directory, record.instanceId, owner, ttlMs),
        );
      }),
    renewTaskLease: (leaseId, ttlMs) =>
      withVerifiedRecord(async (record) => {
        const owner = await currentProcessIdentity();
        return withActivityLock(directory, timeoutMs, () =>
          renewTaskLease(directory, record.instanceId, leaseId, owner, ttlMs),
        );
      }),
    releaseTaskLease: (leaseId) =>
      withVerifiedRecord((record) =>
        withActivityLock(directory, timeoutMs, () =>
          releaseTaskLease(directory, record.instanceId, leaseId),
        ),
      ),
  };

  function start(): Promise<BackendStatus>;
  function start(startOptions: { readonly requireCurrentBuild: true }): Promise<BackendStartResult>;
  async function start(startOptions?: {
    readonly requireCurrentBuild: true;
  }): Promise<BackendStartResult> {
    const deadline = Date.now() + timeoutMs;
    return withStartupLock(directory, timeoutMs, async () => {
      const previous = await readRecord(directory);
      if (previous !== undefined && (await isSameProcess(previous))) {
        if (
          startOptions?.requireCurrentBuild &&
          (previous.buildIdentity !== options.buildIdentity ||
            previous.protocolVersion !== expectedProtocolVersion)
        ) {
          const handoff = await stopIfIdleLocked(previous, true);
          if (handoff.state === "deferred") return handoff;
          return launch(Date.now() + timeoutMs);
        }
        if (Date.now() >= deadline) throw new BackendError("backend.deadline-exceeded");
        const current = await client(previous, deadline).status();
        if (current.state !== "ready") throw new BackendError("backend.busy");
        return current;
      }
      if (await isListening(address)) throw new BackendError("backend.port-conflict");
      if (previous !== undefined) {
        await removeRecord(directory, previous.instanceId);
        await removeActivityRecord(directory, previous.instanceId);
      }
      if (Date.now() >= deadline) throw new BackendError("backend.deadline-exceeded");
      return launch(deadline);
    });
  }

  async function stopIfIdleLocked(
    knownRecord?: RuntimeRecord,
    alreadyVerified = false,
  ): Promise<BackendHandoffResult> {
    const record = knownRecord ?? (await readRecord(directory));
    if (record === undefined) return { state: "stopped" };
    if (!alreadyVerified && !(await isSameProcess(record))) {
      if (await isListening(address)) return { state: "deferred", reason: "unknown-activity" };
      await removeRecord(directory, record.instanceId);
      await removeActivityRecord(directory, record.instanceId);
      return { state: "stopped" };
    }
    if (record.protocolVersion !== expectedProtocolVersion) {
      return { state: "deferred", reason: "unknown-activity" };
    }
    const deadline = shutdownDeadline(record);
    const result = await client(record).stopIfIdle();
    if (result.state === "deferred") return result;
    if (!(await waitForExit(record, deadline))) throw new BackendError("backend.deadline-exceeded");
    await removeRecord(directory, record.instanceId);
    await removeActivityRecord(directory, record.instanceId);
    return { state: "stopped" };
  }

  async function stopLocked(): Promise<BackendStatus> {
    const record = await readRecord(directory);
    if (record === undefined) return status();
    if (!(await isSameProcess(record))) {
      if (await isListening(address)) throw new BackendError("backend.port-conflict");
      await removeRecord(directory, record.instanceId);
      await removeActivityRecord(directory, record.instanceId);
      return stopped;
    }
    const deadline = shutdownDeadline(record);
    if (record.protocolVersion !== expectedProtocolVersion) {
      await stopProtocolMismatchedLifecycle(record, deadline);
    } else {
      await client(record).stop();
      if (!(await waitForExit(record, deadline)))
        throw new BackendError("backend.deadline-exceeded");
    }
    await removeRecord(directory, record.instanceId);
    await removeActivityRecord(directory, record.instanceId);
    return stopped;
  }

  async function stopProtocolMismatchedLifecycle(
    daemon: RuntimeRecord,
    deadline: number,
  ): Promise<void> {
    await signalProcess(daemon, "SIGTERM");
    if (await waitForExit(daemon, deadline)) return;
    await signalProcess(daemon, "SIGKILL");
    if (!(await waitForExit(daemon, Date.now() + FORCE_TERMINATION_WAIT_MS)))
      throw new BackendError("backend.deadline-exceeded");
  }

  function shutdownDeadline(record: RuntimeRecord): number {
    return (
      Date.now() +
      (record.settings?.shutdownTimeoutMs ?? settings.shutdownTimeoutMs) +
      settings.requestTimeoutMs +
      1_000
    );
  }

  async function launch(deadline: number): Promise<BackendStatus> {
    const executable = options.command[0];
    if (!executable) throw new BackendError("backend.invalid-request");
    const instanceId = randomUUID();
    const rerankerBinding = resolveRerankerBinding(reranker, providers, {
      environment: process.env,
    });
    const child = spawn(executable, options.command.slice(1), {
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
      ...(options.daemonArgv0 === undefined ? {} : { argv0: options.daemonArgv0 }),
      env: daemonEnvironment(
        {
          runtimeDirectory: directory,
          instanceId,
          port: Number(address.port || 80),
          ...(logDirectory === undefined ? {} : { logDirectory }),
        },
        process.env,
        rerankerBinding.runtime === undefined
          ? undefined
          : {
              reranker: rerankerBinding.runtime,
              ...(rerankerBinding.apiKey === undefined
                ? {}
                : { rerankerApiKey: rerankerBinding.apiKey }),
            },
      ),
    });
    const exited = childCompletion(child);
    child.stdin?.on("error", () => {
      /* Launch checks child exit; pipe failure is not success. */
    });
    try {
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
      if (child.pid === undefined) {
        throw new BackendError("backend.failed", {
          cause: new Error("Spawned backend daemon has no PID"),
        });
      }
      const process = await processIdentity(child.pid);
      if (process === undefined) {
        throw new BackendError("backend.failed", {
          cause: new Error(
            `Could not observe process identity for spawned daemon PID ${child.pid}`,
          ),
        });
      }
      const record: RuntimeRecord = {
        ...process,
        settings,
        embedding,
        instanceId,
        secret: randomBytes(32).toString("hex"),
        buildIdentity: options.buildIdentity,
        protocolVersion: expectedProtocolVersion,
      };
      await writeRecord(directory, record);
      await withActivityLock(directory, timeoutMs, () =>
        initializeActivityRecord(directory, instanceId),
      );
      // Child cannot bind until its durable ownership records are published.
      child.stdin?.end(instanceId);
      while (Date.now() < deadline) {
        if (child.exitCode !== null || child.signalCode !== null) {
          if (await isListening(address)) throw new BackendError("backend.port-conflict");
          throw new BackendError("backend.failed", {
            cause: new Error(
              `Backend daemon exited before ready (code=${child.exitCode ?? "null"}, signal=${child.signalCode ?? "null"})`,
            ),
          });
        }
        try {
          const result = await client(record, deadline).status();
          if (result.state === "ready") {
            child.unref();
            return result;
          }
        } catch (error) {
          if (
            !(error instanceof BackendError) ||
            !["backend.unavailable", "backend.deadline-exceeded"].includes(error.code)
          )
            throw error;
        }
        await Bun.sleep(25);
      }
      throw new BackendError("backend.deadline-exceeded");
    } catch (error) {
      // Only the exact child launched here is terminated, never a discovered PID.
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
      await removeRecord(directory, instanceId);
      await removeActivityRecord(directory, instanceId);
      if (error instanceof BackendError) throw error;
      throw new BackendError("backend.failed", { cause: error });
    }
  }
}

async function currentProcessIdentity(): Promise<ProcessIdentity> {
  const owner = await processIdentity(process.pid);
  if (owner === undefined) {
    throw new BackendError("backend.state-invalid", {
      cause: new Error(`Could not inspect current process identity for PID ${process.pid}`),
    });
  }
  return owner;
}

export async function signalProcess(
  target: ProcessIdentity,
  signal: "SIGTERM" | "SIGKILL",
): Promise<void> {
  const actual = await processIdentity(target.pid);
  if (actual === undefined) return;
  if (actual.startedAt !== target.startedAt) {
    throw new BackendError("backend.state-invalid", {
      cause: new Error(`Refused to send ${signal} to PID ${target.pid}: process identity changed`),
    });
  }
  try {
    process.kill(target.pid, signal);
  } catch (error) {
    if (error !== null && typeof error === "object" && "code" in error && error.code === "ESRCH")
      return;
    throw new BackendError("backend.state-invalid", { cause: error });
  }
}

async function waitForExit(target: ProcessIdentity, deadline: number): Promise<boolean> {
  while (true) {
    if (!(await isSameProcess(target))) return true;
    if (Date.now() >= deadline) return false;
    await Bun.sleep(25);
  }
}

function childCompletion(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    child.once("close", () => resolve());
    child.once("error", () => resolve());
  });
}

async function isListening(address: URL): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port: Number(address.port || 80) });
    const finish = (value: boolean) => {
      socket.destroy();
      resolve(value);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(300, () => finish(false));
  });
}
