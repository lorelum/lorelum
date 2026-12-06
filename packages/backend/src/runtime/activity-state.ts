import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

import { BackendError } from "../protocol/errors";
import { sqliteExclusiveLock } from "./coordination/sqlite-exclusive-lock";
import {
  checkDirectory,
  hasCode,
  readPrivateJsonFile,
  writePrivateJsonFile,
} from "./runtime-state";
import type { ProcessIdentity } from "./process-identity";

const MAX_ACTIVITY_RECORD_BYTES = 8_192;
const uuidSchema = z.string().uuid();
const activityKinds = [
  "daemon-startup",
  "model-preparation",
  "index-operation",
  "handoff-stop",
] as const;

export type RuntimeActivityKind = (typeof activityKinds)[number];
export type RuntimeActivityReason = "idle" | "active-long-task" | "unknown-activity";

const processIdentitySchema = z.strictObject({
  pid: z.int().positive(),
  startedAt: z.string().min(1).max(256),
});

export const hostTaskLeaseSchema = z.strictObject({
  leaseId: uuidSchema,
  owner: processIdentitySchema,
  heartbeatAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
});
export type HostTaskLease = z.infer<typeof hostTaskLeaseSchema>;

const runtimeActivityStructureSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    instanceId: uuidSchema,
    activities: z.array(z.enum(activityKinds)).max(activityKinds.length),
    leases: z.array(hostTaskLeaseSchema).max(32),
  })
  .superRefine((record, context) => {
    if (new Set(record.activities).size !== record.activities.length) {
      context.addIssue({ code: "custom", message: "Runtime activities must be unique." });
    }
    if (new Set(record.leases.map((lease) => lease.leaseId)).size !== record.leases.length) {
      context.addIssue({ code: "custom", message: "Runtime lease IDs must be unique." });
    }
  });

export const runtimeActivityRecordSchema = runtimeActivityStructureSchema.superRefine(
  (record, context) => {
    if (Buffer.byteLength(JSON.stringify(record), "utf8") > MAX_ACTIVITY_RECORD_BYTES) {
      context.addIssue({ code: "custom", message: "Runtime activity record is too large." });
    }
  },
);
export type RuntimeActivityRecord = z.infer<typeof runtimeActivityRecordSchema>;

export type RuntimeActivityAssessment =
  | { readonly state: "idle"; readonly reason: "idle" }
  | { readonly state: "active"; readonly reason: "active-long-task" }
  | { readonly state: "unknown"; readonly reason: "unknown-activity" };

export interface LeaseGrant {
  readonly leaseId: string;
  readonly expiresAt: string;
}

export function activityPath(directory: string): string {
  return join(directory, "activity.json");
}

/** Separate from lifecycle start/stop locking so a starting daemon can publish readiness safely. */
export async function withActivityLock<T>(
  directory: string,
  timeoutMs: number,
  run: () => Promise<T>,
): Promise<T> {
  return sqliteExclusiveLock.withLock(join(directory, "activity-lock"), timeoutMs, run);
}

export async function readActivityRecord(
  directory: string,
): Promise<RuntimeActivityRecord | undefined> {
  const path = activityPath(directory);
  const raw = await readPrivateJsonFile(directory, path, MAX_ACTIVITY_RECORD_BYTES);
  if (raw === undefined) return undefined;
  const parsed = runtimeActivityStructureSchema.safeParse(raw);
  if (!parsed.success) {
    throw new BackendError("backend.state-invalid", {
      cause: new Error(`Activity record ${path} schema invalid: ${parsed.error.message}`),
    });
  }
  return parsed.data;
}

export async function writeActivityRecord(
  directory: string,
  record: z.input<typeof runtimeActivityRecordSchema>,
): Promise<void> {
  const parsed = runtimeActivityStructureSchema.safeParse(record);
  if (!parsed.success) {
    throw new BackendError("backend.state-invalid", {
      cause: new Error(`Activity record write schema invalid: ${parsed.error.message}`),
    });
  }
  await checkDirectory(directory, true);
  await writePrivateJsonFile(
    activityPath(directory),
    join(directory, `activity-${randomUUID()}.tmp`),
    JSON.stringify(parsed.data),
    MAX_ACTIVITY_RECORD_BYTES,
    true,
  );
}

export async function initializeActivityRecord(
  directory: string,
  instanceId: string,
): Promise<RuntimeActivityRecord> {
  const record: RuntimeActivityRecord = {
    schemaVersion: 1,
    instanceId,
    activities: ["daemon-startup"],
    leases: [],
  };
  await writeActivityRecord(directory, record);
  return record;
}

export async function setRuntimeActivity(
  directory: string,
  instanceId: string,
  kind: RuntimeActivityKind,
  active: boolean,
): Promise<RuntimeActivityRecord> {
  const current = await requiredActivityRecord(directory, instanceId);
  const activities = new Set(current.activities);
  if (active && kind !== "handoff-stop" && activities.has("handoff-stop"))
    throw new BackendError("backend.busy");
  if (active) activities.add(kind);
  else activities.delete(kind);
  const next: RuntimeActivityRecord = {
    ...current,
    activities: [...activities].sort(),
  };
  await writeActivityRecord(directory, next);
  return next;
}

export async function grantTaskLease(
  directory: string,
  instanceId: string,
  owner: ProcessIdentity,
  ttlMs: number,
  now = Date.now(),
): Promise<LeaseGrant> {
  const current = await requiredActivityRecord(directory, instanceId);
  const leaseId = randomUUID();
  const expiresAt = new Date(now + validateLeaseDuration(ttlMs)).toISOString();
  const next: RuntimeActivityRecord = {
    ...current,
    leases: [
      ...current.leases.filter((lease) => Date.parse(lease.expiresAt) > now),
      {
        leaseId,
        owner,
        heartbeatAt: new Date(now).toISOString(),
        expiresAt,
      },
    ],
  };
  await writeActivityRecord(directory, next);
  return { leaseId, expiresAt };
}

export async function renewTaskLease(
  directory: string,
  instanceId: string,
  leaseId: string,
  owner: ProcessIdentity,
  ttlMs: number,
  now = Date.now(),
): Promise<LeaseGrant> {
  if (!uuidSchema.safeParse(leaseId).success) throw new BackendError("backend.invalid-request");
  const current = await requiredActivityRecord(directory, instanceId);
  const currentLease = current.leases.find((lease) => lease.leaseId === leaseId);
  if (currentLease === undefined) throw new BackendError("backend.operation-expired");
  const expiresAt = new Date(now + validateLeaseDuration(ttlMs)).toISOString();
  const next: RuntimeActivityRecord = {
    ...current,
    leases: current.leases
      .filter((lease) => lease.leaseId === leaseId || Date.parse(lease.expiresAt) > now)
      .map((lease) =>
        lease.leaseId === leaseId
          ? { ...lease, owner, heartbeatAt: new Date(now).toISOString(), expiresAt }
          : lease,
      ),
  };
  await writeActivityRecord(directory, next);
  return { leaseId, expiresAt };
}

export async function releaseTaskLease(
  directory: string,
  instanceId: string,
  leaseId: string,
): Promise<void> {
  if (!uuidSchema.safeParse(leaseId).success) throw new BackendError("backend.invalid-request");
  const current = await requiredActivityRecord(directory, instanceId);
  if (!current.leases.some((lease) => lease.leaseId === leaseId))
    throw new BackendError("backend.operation-expired");
  await writeActivityRecord(directory, {
    ...current,
    leases: current.leases.filter((lease) => lease.leaseId !== leaseId),
  });
}

export async function removeActivityRecord(directory: string, instanceId: string): Promise<void> {
  const current = await readActivityRecord(directory);
  if (current?.instanceId !== instanceId) return;
  try {
    await unlink(activityPath(directory));
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}

/** Expired leases do not protect a daemon from an idle handoff. */
export function assessRuntimeActivity(
  record: RuntimeActivityRecord | undefined,
  instanceId: string,
  now = Date.now(),
): RuntimeActivityAssessment {
  if (record === undefined || record.instanceId !== instanceId)
    return { state: "unknown", reason: "unknown-activity" };
  if (record.activities.length > 0) return { state: "active", reason: "active-long-task" };
  if (record.leases.some((lease) => Date.parse(lease.expiresAt) > now))
    return { state: "active", reason: "active-long-task" };
  return { state: "idle", reason: "idle" };
}

async function requiredActivityRecord(
  directory: string,
  instanceId: string,
): Promise<RuntimeActivityRecord> {
  const current = await readActivityRecord(directory);
  if (current === undefined || current.instanceId !== instanceId)
    throw new BackendError("backend.state-invalid");
  return current;
}

function validateLeaseDuration(ttlMs: number): number {
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1_000 || ttlMs > 300_000)
    throw new BackendError("backend.invalid-request");
  return ttlMs;
}
