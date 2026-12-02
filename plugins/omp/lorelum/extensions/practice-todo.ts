import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolCallEvent,
  ToolCallEventResult,
} from "@oh-my-pi/pi-coding-agent";
import {
  readReminderRecord,
  removePendingDismissal,
  writeReminderFile,
  type Reminder,
  type ReminderChange,
  type ReminderRecord,
} from "./reminder-files";
import { createBridgeExecutor } from "./subprocess";

const LEGACY_ENTRY = "lorelum.practice-todo";
const RECORD = "lorelum.reminder-record";

interface TodoDetails {
  op: string;
  phases: { tasks: { content: string }[] }[];
}

function alreadyRegistered(
  reminders: Map<string, Reminder>,
  action: "query" | "get",
  question: string,
  includeClosed: boolean,
): boolean {
  for (const item of reminders.values()) {
    if (
      (includeClosed || !item.closed) &&
      (item.action ?? "query") === action &&
      item.question === question
    )
      return true;
  }
  return false;
}

interface RunningLookup {
  id: string;
  directory: string;
  reminder: Reminder;
  capture: { directory: string; output: string };
}

function removeCapture(directory: string): void {
  rmSync(directory, { recursive: true, force: true });
}

// Use a literal operand without shell expansion or command chaining.
const lookupPrefix =
  /^(lore(?:\.cmd)?)[ \t]+(query|get)[ \t]+("([^"“”„‟\r\n\\`$%!]+)"|([a-zA-Z0-9_][\w.-]*))(?=[ \t]|$)/;
const reminderSuffix = /^[ \t]+--todo[ \t]+(P[1-9]\d*)$/;
const dismissCommand = /^lore(?:\.cmd)?[ \t]+reminder[ \t]+dismiss[ \t]+(P[1-9]\d*)$/;

function hasDismissalReceipt(
  result: { isError: boolean; content: readonly { type: string; text?: string }[] },
  id: string,
  historical = false,
): boolean {
  return (
    !result.isError &&
    result.content.some((part) => {
      if (part.type !== "text" || !part.text) return false;
      try {
        const receipt = JSON.parse(part.text);
        return (
          receipt?.ok === true &&
          receipt.command === "reminder.dismiss" &&
          receipt.data?.id === id &&
          receipt.data.state === "dismissed"
        );
      } catch {
        // Older branches contain the original two-line CLI receipt.
        return (
          historical && part.text.trimEnd().replace(/\r\n/g, "\n") === `id: ${id}\nstate: dismissed`
        );
      }
    })
  );
}

export type PreparePracticeLookup = (
  event: ToolCallEvent,
  ctx: ExtensionContext,
) => ToolCallEventResult | undefined | Promise<ToolCallEventResult | undefined>;

function completedLookup(text: string, reminder: Reminder): boolean {
  try {
    const result = JSON.parse(text);
    if (result?.ok !== true || result.command !== (reminder.action ?? "query")) return false;
    if (reminder.action === "get") {
      return (
        result.data?.practice?.id === reminder.question &&
        typeof result.data.practice.body === "string"
      );
    }
    return (
      Array.isArray(result.data?.results) &&
      (result.data.results.length > 0 || result.data.empty?.nextAction === "finish-lookup")
    );
  } catch {
    return false;
  }
}

export default function practiceTodo(
  api: ExtensionAPI,
  execute = createBridgeExecutor(),
): PreparePracticeLookup {
  let reminders = new Map<string, Reminder>();
  let generation = 0;
  let ready = Promise.resolve();
  const directories = new Map<string, Promise<string>>();
  const dismissals = new Map<string, { id: string; directory: string; record: ReminderRecord }>();
  const running = new Map<string, RunningLookup>();

  function locate(
    ctx: ExtensionContext,
    sessionId: string,
    event: "reminder-directory" | "read-reminder-directory" = "reminder-directory",
  ): Promise<string> {
    const key = `${event}:${sessionId}`;
    const cached = directories.get(key);
    if (cached) return cached;
    const directory = execute({
      cwd: ctx.cwd,
      signal: new AbortController().signal,
      request: { event, sessionId },
    }).then(({ code, stdout }) => {
      if (code !== 0) throw new Error("Could not open this session's Lorelum reminder directory.");
      const result: { directory?: unknown } = JSON.parse(stdout);
      if (typeof result.directory !== "string")
        throw new Error("Missing Lorelum reminder directory.");
      return result.directory;
    });
    directories.set(key, directory);
    void directory.catch(() => directories.delete(key));
    return directory;
  }

  function apply(target: Map<string, Reminder>, change: ReminderChange): void {
    if ("added" in change) {
      for (const [id, reminder] of change.added) target.set(id, reminder);
    } else {
      const reminder = target.get(change.id);
      if (reminder) reminder.closed = true;
    }
  }

  function save(ctx: ExtensionContext, directory: string, change: ReminderChange): void {
    const record = { sessionId: ctx.sessionManager.getSessionId(), key: crypto.randomUUID() };
    writeReminderFile(directory, `${record.key}.json`, change);
    api.appendEntry(RECORD, record);
    apply(reminders, change);
  }

  function finishDismissal(callId: string, leavingBranch = false): void {
    const scope = dismissals.get(callId);
    if (!scope) return;
    dismissals.delete(callId);
    removePendingDismissal(scope.directory, scope.record.key);
    if (leavingBranch) return;
    const change = readReminderRecord(scope.directory, scope.record);
    if (change) apply(reminders, change);
  }

  function clearRunning(leavingBranch = false): void {
    for (const { capture } of running.values()) removeCapture(capture.directory);
    running.clear();
    for (const callId of dismissals.keys()) finishDismissal(callId, leavingBranch);
  }

  function restore(_event: unknown, ctx: ExtensionContext): Promise<void> {
    const epoch = ++generation;
    reminders = new Map();
    const branch = ctx.sessionManager.getBranch();
    const inherited = new Map<string, Reminder>();
    const unconfirmed = new Map<string, ReminderRecord>();
    async function replay(record: ReminderRecord): Promise<void> {
      const directory = await locate(ctx, record.sessionId, "read-reminder-directory");
      if (epoch !== generation) return;
      const change = readReminderRecord(directory, record);
      if (change) apply(inherited, change);
    }
    ready = (async () => {
      clearRunning(true);
      for (const entry of branch) {
        if (epoch !== generation) return;
        if (entry.type === "message" && entry.message.role === "toolResult") {
          const result = entry.message;
          const record = unconfirmed.get(result.toolCallId);
          if (
            record?.binding &&
            result.toolName === "bash" &&
            hasDismissalReceipt(result, record.binding.id, true)
          ) {
            apply(inherited, { id: record.binding.id });
            unconfirmed.delete(result.toolCallId);
          }
        }
        if (entry.type !== "custom") continue;
        if (entry.customType === LEGACY_ENTRY && Array.isArray(entry.data)) {
          inherited.clear();
          for (const [id, reminder] of entry.data as [string, Reminder][]) {
            inherited.set(id, { ...reminder });
          }
        } else if (entry.customType === RECORD) {
          const record = entry.data as ReminderRecord;
          if (record.binding) {
            unconfirmed.set(record.binding.callId, record);
          } else {
            await replay(record);
          }
        }
      }
      // A CLI can commit even when no successful Bash result reaches the branch.
      for (const record of unconfirmed.values()) {
        if (epoch !== generation) return;
        await replay(record);
      }
      if (epoch === generation) reminders = inherited;
    })();
    return ready;
  }

  api.on("session_start", restore);
  api.on("session_switch", restore);
  api.on("session_branch", restore);
  api.on("session_tree", restore);
  api.on("turn_end", () => clearRunning());
  api.on("session_shutdown", () => {
    generation++;
    clearRunning(true);
  });

  api.on("tool_result", async (event, ctx) => {
    if (event.toolName !== "bash") return;
    const scope = dismissals.get(event.toolCallId);
    if (scope) {
      if (hasDismissalReceipt(event, scope.id)) {
        // The CLI has consumed .pending. There is nothing to revoke or read back.
        dismissals.delete(event.toolCallId);
        apply(reminders, { id: scope.id });
      } else {
        finishDismissal(event.toolCallId);
      }
      return;
    }
    const lookup = running.get(event.toolCallId);
    if (!lookup) return;
    running.delete(event.toolCallId);
    const { id, reminder, directory, capture } = lookup;
    let text: string | undefined;
    try {
      text = readFileSync(capture.output, "utf8");
    } catch {
      // A denied or interrupted call may not create the capture.
    } finally {
      removeCapture(capture.directory);
    }
    if (reminders.get(id) !== reminder) return;

    let status = `Lorelum reminder ${id} remains pending.`;
    if (!event.isError && text && completedLookup(text, reminder)) {
      try {
        save(ctx, directory, { id });
        status = `Lorelum reminder ${id} completed.`;
      } catch {
        status = `Lorelum reminder ${id} remains pending because its completion could not be saved.`;
      }
    }
    return {
      content: [
        ...(text ? [{ type: "text" as const, text }] : []),
        ...event.content.filter((item) => item.type !== "text" || item.text.trim().length > 0),
        { type: "text", text: status },
      ],
    };
  });

  api.on("tool_result", async (event, ctx) => {
    if (event.toolName !== "todo") return;
    if (event.isError) return;
    const epoch = generation;
    let status: string | undefined;
    try {
      await ready;
      if (epoch !== generation) return;
      const details = event.details as TodoDetails | undefined;
      if (!details) return;
      const { op, phases } = details;
      if (op === "init" || op === "append") {
        // Only submitted append items identify the new tasks in the committed plan.
        const appended = op === "append" ? new Set<string>(event.input.items) : undefined;
        const added: [string, Reminder][] = [];
        let directory: string | undefined;
        for (const { tasks } of phases) {
          for (const { content } of tasks) {
            if (appended && !appended.has(content)) continue;
            for (const [, kind, value] of content.matchAll(/\[(query|get):\s*([^\]\r\n]+)\]/g)) {
              const action = kind === "get" ? "get" : "query";
              const question = value.trim();
              if (!question) continue;
              if (alreadyRegistered(reminders, action, question, op === "init")) continue;
              if (!directory) {
                directory = await locate(ctx, ctx.sessionManager.getSessionId());
                if (epoch !== generation) return;
                // Another todo result can register this marker during the directory lookup.
                if (alreadyRegistered(reminders, action, question, op === "init")) continue;
              }
              if (added.some(([, item]) => item.action === action && item.question === question))
                continue;
              added.push([
                `P${reminders.size + added.length + 1}`,
                { action, question, closed: false },
              ]);
            }
          }
        }
        if (directory && added.length) save(ctx, directory, { added });
      } else if (op !== "start" && op !== "done") {
        return;
      }
    } catch {
      status =
        "Could not synchronize this session's Lorelum reminders. The native todo was not changed by Lorelum.";
    }
    if (epoch !== generation) return;
    const pending: string[] = [];
    for (const [id, { action, question, closed }] of reminders) {
      if (!closed) pending.push(`${id}: [${action ?? "query"}: ${question}]`);
    }
    if (pending.length) {
      const list = `Pending Lorelum reminders:\n${pending.join("\n")}`;
      status = status ? `${status}\n${list}` : list;
    }
    if (status) return { content: [...event.content, { type: "text", text: status }] };
  });

  return (event, ctx) => {
    if (event.toolName !== "bash" || typeof event.input.command !== "string") return;
    const command = event.input.command.trim();
    const dismiss = dismissCommand.exec(command);
    const match = lookupPrefix.exec(command);
    if (!dismiss && !match) return;
    const suffix = match ? command.slice(match[0].length) : "";
    if (!dismiss && !/(?:^|[ \t])--todo(?:[ \t=]|$)/.test(suffix)) return;
    const id = dismiss?.[1] ?? reminderSuffix.exec(suffix)?.[1];
    if (!id)
      return {
        block: true,
        reason: "Use one standalone lore query/get command with a literal target and --todo ID.",
      };
    const epoch = generation;
    return ready
      .then(async (): Promise<ToolCallEventResult> => {
        if (epoch !== generation) return { block: true, reason: "The reminder branch changed." };
        const reminder = reminders.get(id);
        if (!reminder || reminder.closed) {
          return {
            block: true,
            reason: `Lorelum reminder ${id} is ${reminder ? "settled" : "unknown"} in this branch. No lookup ran.`,
          };
        }
        if (match) {
          const [, , action, , quoted, bare] = match;
          const target = quoted ?? bare;
          if (
            action !== (reminder.action ?? "query") ||
            target !== reminder.question ||
            target.startsWith("-")
          ) {
            return {
              block: true,
              reason: `Command does not match Lorelum reminder ${id}. No lookup ran.`,
            };
          }
        }
        if (
          event.input.async === true ||
          event.input.pty === true ||
          event.input.name ||
          event.input.ready != null ||
          event.input.notify != null
        ) {
          return { block: true, reason: `Run Lorelum reminder ${id} as a foreground Bash call.` };
        }
        const directory = await locate(ctx, ctx.sessionManager.getSessionId());
        if (epoch !== generation) return { block: true, reason: "The reminder branch changed." };
        if (reminder.closed) {
          return {
            block: true,
            reason: `Lorelum reminder ${id} is settled in this branch. No lookup ran.`,
          };
        }
        for (const active of dismissals.values()) {
          if (active.id === id) {
            return {
              block: true,
              reason: `Lorelum reminder ${id} already has a dismissal in progress.`,
            };
          }
        }
        for (const lookup of running.values()) {
          if (lookup.id !== id) continue;
          return {
            block: true,
            reason: `Lorelum reminder ${id} is already running. No lookup ran.`,
          };
        }
        if (!match) {
          const sessionId = ctx.sessionManager.getSessionId();
          const callId = event.toolCallId;
          const record = {
            sessionId,
            key: crypto.randomUUID(),
            dismissal: true as const,
            binding: { id, callId },
          };
          dismissals.set(callId, { id, directory, record });
          try {
            // Persist the reference before permitting the CLI to commit its outcome.
            api.appendEntry(RECORD, record);
            await ctx.sessionManager.ensureOnDisk();
            if (epoch !== generation || !dismissals.has(callId)) {
              return { block: true, reason: "The reminder branch changed." };
            }
            writeReminderFile(directory, `${record.key}.pending`, record.binding);
          } catch {
            dismissals.delete(callId);
            return {
              block: true,
              reason: "Could not save the dismissal scope. The reminder is still pending.",
            };
          }
          return {
            input: {
              ...event.input,
              command: `LORELUM_REMINDER_RECORD=${record.key} ${command} --json`,
            },
          };
        }
        const [, executable, action, literal] = match;
        const capture = mkdtempSync(join(tmpdir(), "lore-lookup-"));
        const output = join(capture, "result.json");
        // Foreground omp Bash uses its POSIX shell, including on Windows.
        const path = process.platform === "win32" ? output.replaceAll("\\", "/") : output;
        const quotedPath = `'${path.replaceAll("'", "'\\''")}'`;
        running.set(event.toolCallId, {
          id,
          reminder,
          directory,
          capture: { directory: capture, output },
        });
        return {
          input: {
            ...event.input,
            command: `${executable} ${action} ${literal} --json > ${quotedPath}`,
          },
        };
      })
      .catch(() => ({
        block: true,
        reason:
          "Could not open this session's Lorelum reminders. Reopen the session before retrying.",
      }));
  };
}
