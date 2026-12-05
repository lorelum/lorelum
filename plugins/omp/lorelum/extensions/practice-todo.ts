import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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

const RECORD = "lorelum.reminder-record";
const MEMORY_CHANGE = "lorelum.reminder-memory-change";

interface TodoDetails {
  op: string;
  phases: { tasks: { content: string }[] }[];
}

function* reminderMarkers(content: string) {
  const opener = /\[(query|get):/g;
  for (let match = opener.exec(content); match; match = opener.exec(content)) {
    const start = opener.lastIndex;
    let end = start;
    let depth = 1;
    for (; end < content.length; end++) {
      const char = content[end];
      if (char === "\n" || char === "\r") break;
      if (char === "[") depth++;
      if (char === "]" && --depth === 0) break;
    }
    opener.lastIndex = end + 1;
    if (depth === 0) {
      const question = content.slice(start, end).trim();
      if (question) yield [match[1] === "get" ? "get" : "query", question] as const;
    }
  }
}

function alreadyRegistered(
  reminders: Map<string, Reminder>,
  action: "query" | "get",
  question: string,
  includeClosed: boolean,
): boolean {
  for (const item of reminders.values()) {
    if ((includeClosed || !item.closed) && item.action === action && item.question === question)
      return true;
  }
  return false;
}

interface RunningLookup {
  id: string;
  directory: string | undefined;
  reminder: Reminder;
  capture: { directory: string; output: string };
}

function removeCapture(directory: string): void {
  rmSync(directory, { recursive: true, force: true });
}

// Identify one shell word without evaluating it. Only the registered literal is
// ever copied into the approved command.
const lookupPrefix =
  /^(lore(?:\.cmd)?)[ \t]+(query|get)[ \t]+((?:'[^'\r\n]*'|"(?:\\[^\r\n]|[^"\\\r\n])*"|\\[^\r\n]|[^'"\s\\])+)(?=[ \t]|$)/;
const reminderSuffix = /^[ \t]+--todo[ \t]+(P[1-9]\d*)$/;
const dismissCommand = /^lore(?:\.cmd)?[ \t]+reminder[ \t]+dismiss[ \t]+(P[1-9]\d*)$/;

function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function matchesLiteral(word: string, value: string): boolean {
  if (/^[\w.-]+$/.test(word)) return word === value;
  if (word.startsWith('"') && word.endsWith('"')) {
    const text = word.slice(1, -1);
    return text === value || text.replace(/\\(["\\$`])/g, "$1") === value;
  }
  return word === quoteLiteral(value) || word === `'${value.replaceAll("'", `'"'"'`)}'`;
}

function hasDismissalReceipt(
  result: { isError: boolean; content: readonly { type: string; text?: string }[] },
  id: string,
): boolean {
  return (
    !result.isError &&
    result.content.some((part) => {
      if (part.type !== "text" || !part.text) return false;
      try {
        // CLI JSON is one line. Headless omp can append its PTY notice to the same text block.
        const end = part.text.indexOf("\n");
        const receipt = JSON.parse(end < 0 ? part.text : part.text.slice(0, end));
        return (
          receipt?.ok === true &&
          receipt.command === "reminder.dismiss" &&
          receipt.data?.id === id &&
          receipt.data.state === "dismissed"
        );
      } catch {
        return false;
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
    if (result?.ok !== true || result.command !== reminder.action) return false;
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
  const temporaryDismissals = new Map<string, string>();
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
      if (reminder) target.set(change.id, { ...reminder, closed: true });
    }
  }

  function save(
    ctx: ExtensionContext,
    directory: string | undefined,
    change: ReminderChange,
  ): void {
    if (directory) {
      const record = { sessionId: ctx.sessionManager.getSessionId(), key: crypto.randomUUID() };
      writeReminderFile(directory, `${record.key}.json`, change);
      api.appendEntry(RECORD, record);
    } else {
      api.appendEntry(MEMORY_CHANGE, change);
    }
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
      const directory =
        temporaryDismissals.get(record.key) ??
        (await locate(ctx, record.sessionId, "read-reminder-directory"));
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
            hasDismissalReceipt(result, record.binding.id)
          ) {
            apply(inherited, { id: record.binding.id });
            unconfirmed.delete(result.toolCallId);
          }
        }
        if (entry.type !== "custom") continue;
        if (entry.customType === MEMORY_CHANGE) {
          apply(inherited, entry.data as ReminderChange);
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
    for (const directory of temporaryDismissals.values()) removeCapture(directory);
    temporaryDismissals.clear();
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
            for (const [action, question] of reminderMarkers(content)) {
              if (alreadyRegistered(reminders, action, question, op === "init")) continue;
              if (!directory && ctx.sessionManager.getSessionFile()) {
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
        if (added.length) save(ctx, directory, { added });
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
      if (!closed) pending.push(`${id}: [${action}: ${question}]`);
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
    if (!dismiss && !match) {
      if (
        /^lore(?:\.cmd)?[ \t]+(?:query|get)[ \t]/.test(command) &&
        /[ \t]--todo[ \t]+P[1-9]\d*$/.test(command)
      )
        return { block: true, reason: "Quote the entire literal target before --todo ID." };
      return;
    }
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
          const [, , action, word] = match;
          if (action !== reminder.action || !matchesLiteral(word!, reminder.question)) {
            return {
              block: true,
              reason: `Command does not match Lorelum reminder ${id}. No lookup ran.`,
            };
          }
        }
        if (
          event.input.async === true ||
          event.input.name ||
          event.input.ready != null ||
          event.input.notify != null
        ) {
          return { block: true, reason: `Run Lorelum reminder ${id} as a foreground Bash call.` };
        }
        let directory = ctx.sessionManager.getSessionFile()
          ? await locate(ctx, ctx.sessionManager.getSessionId())
          : undefined;
        if (epoch !== generation) return { block: true, reason: "The reminder branch changed." };
        if (reminders.get(id)?.closed) {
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
          const temporary = !directory;
          const record = {
            sessionId,
            key: crypto.randomUUID(),
            dismissal: true as const,
            binding: { id, callId },
          };
          if (!directory) {
            directory = join(tmpdir(), `lore-dismiss-${record.key}`);
            mkdirSync(directory, { mode: 0o700 });
            temporaryDismissals.set(record.key, directory);
          }
          dismissals.set(callId, { id, directory, record });
          try {
            // Persist the reference before permitting the CLI to commit its outcome.
            api.appendEntry(RECORD, record);
            await ctx.sessionManager.ensureOnDisk();
            if (epoch !== generation || !dismissals.has(callId)) {
              return { block: true, reason: "The reminder branch changed." };
            }
            writeReminderFile(directory, `${record.key}.pending`, {
              ...record.binding,
              ...(temporary && { sessionId }),
            });
          } catch (error) {
            dismissals.delete(callId);
            writePracticeTodoDiagnostic("save dismissal scope failed", error);
            return {
              block: true,
              reason: "Could not save the dismissal scope. The reminder is still pending.",
            };
          }
          return {
            input: {
              ...event.input,
              pty: true,
              command: `LORELUM_REMINDER_RECORD=${temporary ? "temp-" : ""}${record.key} ${command} --json`,
            },
          };
        }
        const [, executable, action] = match;
        const capture = mkdtempSync(join(tmpdir(), "lore-lookup-"));
        const output = join(capture, "result.json");
        const path = process.platform === "win32" ? output.replaceAll("\\", "/") : output;
        // Omp 19.1 auto-backgrounds even async:false. PTY mode waits for exit
        // in the embedded POSIX shell, including its headless fallback.
        // Keep question text out of Windows .cmd argv (which cmd reparses).
        const target = quoteLiteral(reminder.question);
        running.set(event.toolCallId, {
          id,
          reminder,
          directory,
          capture: { directory: capture, output },
        });
        return {
          input: {
            ...event.input,
            pty: true,
            command: `printf '%s' ${target} | ${executable} ${action} --json --omp-reminder-stdin > ${quoteLiteral(path)}`,
          },
        };
      })
      .catch((error: unknown) => {
        writePracticeTodoDiagnostic("open session reminders failed", error);
        return {
          block: true,
          reason:
            "Could not open this session's Lorelum reminders. Check your local lore installation or reopen the session before retrying.",
        };
      });
  };
}

function writePracticeTodoDiagnostic(stage: string, error: unknown): void {
  const detail =
    error instanceof Error && error.message.trim().length > 0
      ? error.message.replace(/\bBearer\s+\S+/gi, "Bearer [redacted]").slice(0, 200)
      : undefined;
  try {
    process.stderr.write(`lorelum omp reminder: ${stage}${detail ? ` (${detail})` : ""}\n`);
  } catch {
    // A diagnostic sink failure must not alter the tool call outcome.
  }
}
