import { sessionRefSchema } from "@lorelum/backend/client";
import {
  createRevision,
  isSnapshot,
  readRevision,
  reminderId,
  revisionId,
  revokeDismiss,
} from "./store.js";

/** The host passes only revisions selected from its public active branch path. */
export function handleReminderBridge(request: Record<string, unknown>) {
  const { revision, operation } = request;
  if (typeof revision !== "string" || !revisionId.test(revision)) {
    throw new Error("Invalid reminder revision.");
  }
  if (operation === "read") {
    const snapshot = readRevision(revision);
    if (!snapshot) throw new Error("Reminder revision is unavailable.");
    return { snapshot };
  }
  if (operation === "revoke") {
    return { snapshot: revokeDismiss(revision) };
  }
  if (operation === "create" && isSnapshot(request.snapshot)) {
    createRevision(revision, request.snapshot);
    return { saved: true };
  }
  if (operation === "stage-dismiss" && isSnapshot(request.snapshot)) {
    const { sessionId, callId, id } = request;
    if (
      typeof sessionId !== "string" ||
      !sessionRefSchema.safeParse({ hostKey: "omp", sessionId }).success ||
      typeof callId !== "string" ||
      !callId ||
      typeof id !== "string" ||
      !reminderId.test(id) ||
      !request.snapshot.some(([key, item]) => key === id && !item.closed)
    ) {
      throw new Error("Invalid dismissal binding.");
    }
    createRevision(revision, request.snapshot, { sessionId, callId, id });
    return { saved: true };
  }
  throw new Error("Invalid reminder bridge request.");
}
