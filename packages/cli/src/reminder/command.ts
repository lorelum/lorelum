import { createSessionService, sessionRefSchema } from "@lorelum/backend/client";
import { join } from "node:path";
import type { CommandDefinition } from "../registry.js";
import { CliError, frameworkErrorCodes, invalidInvocationError } from "../runtime/errors.js";
import { dismissReminder, reminderId, reminderRecordId } from "./store.js";

export function createDismissReminderCommand(): CommandDefinition {
  return {
    name: "reminder.dismiss",
    summary: "Dismiss one pending lookup in the active agent reminder scope without running it.",
    positionals: [{ name: "id", required: true }],
    options: [],
    resultSchema: {
      type: "object",
      additionalProperties: false,
      required: ["id", "state"],
      properties: { id: { type: "string" }, state: { const: "dismissed" } },
    },
    errorCodes: [...frameworkErrorCodes, "reminder.inactive", "reminder.write-failed"],
    exitCodes: [0, 2],
    async handler({ positionals: [id] }) {
      if (!id || !reminderId.test(id))
        throw invalidInvocationError("Expected a reminder ID such as P1.");
      const record = process.env.LORELUM_REMINDER_RECORD;
      const session = sessionRefSchema.safeParse({
        hostKey: "omp",
        sessionId: process.env.PI_SESSION_ID,
      });
      const callId = process.env.PI_TOOL_CALL_ID;
      if (!record || !reminderRecordId.test(record) || !session.success || !callId) {
        throw new CliError(
          "reminder.inactive",
          "Run this command in the agent branch that owns the pending reminder.",
        );
      }
      let state: ReturnType<typeof dismissReminder>;
      try {
        const directory = join(createSessionService().sessionDirectory(session.data), "reminders");
        state = dismissReminder(directory, record, { callId, id });
      } catch (cause) {
        throw new CliError(
          "reminder.write-failed",
          "Could not save the dismissal. The reminder was not dismissed.",
          undefined,
          { cause },
        );
      }
      if (state !== "dismissed") {
        throw new CliError(
          "reminder.inactive",
          "No active dismissal for that reminder in this call.",
        );
      }
      return { data: { id, state } };
    },
  };
}
