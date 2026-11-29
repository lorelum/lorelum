import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolCallEvent,
  ToolCallEventResult,
} from "@oh-my-pi/pi-coding-agent";
import { createBridgeExecutor, type BridgeRequest } from "./subprocess";

const ENTRY = "lorelum.practice-todo";
const REVISION = "lorelum.reminder-revision";

interface Reminder {
  action?: "query" | "get";
  question: string;
  closed: boolean;
}

interface TodoDetails {
  op: string;
  phases: { tasks: { content: string }[] }[];
}

interface RunningLookup {
  id: string;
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
  let tail = Promise.resolve();
  let dismissal: { callId: string; revision: string } | undefined;
  let recoveryRequired = false;
  const todoCalls = new Set<string>();
  const running = new Map<string, RunningLookup>();

  async function bridge(
    ctx: ExtensionContext,
    request: Omit<Extract<BridgeRequest, { event: "reminders" }>, "event">,
  ): Promise<{ snapshot?: [string, Reminder][]; saved?: boolean }> {
    const result = await execute({
      cwd: ctx.cwd,
      signal: new AbortController().signal,
      request: { event: "reminders", ...request },
    });
    if (result.code !== 0) throw new Error("Lorelum reminder storage is unavailable.");
    return JSON.parse(result.stdout);
  }

  function serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = tail.then(operation);
    tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }

  async function save(
    next: Map<string, Reminder>,
    ctx: ExtensionContext,
    epoch: number,
  ): Promise<void> {
    const revision = crypto.randomUUID();
    const result = await bridge(ctx, { operation: "create", revision, snapshot: [...next] });
    if (!result.saved || epoch !== generation)
      throw new Error("Reminder revision was not saved to this branch.");
    api.appendEntry(REVISION, revision);
    reminders = next;
  }

  async function finishDismissal(ctx: ExtensionContext): Promise<void> {
    const active = dismissal;
    if (!active) return;
    try {
      const { snapshot } = await bridge(ctx, { operation: "revoke", revision: active.revision });
      if (!snapshot) throw new Error("Could not reload reminders after dismissal.");
      reminders = new Map(snapshot);
    } catch (error) {
      recoveryRequired = true;
      throw error;
    } finally {
      dismissal = undefined;
    }
  }

  function clearRunning(): void {
    for (const { capture } of running.values()) removeCapture(capture.directory);
    running.clear();
    todoCalls.clear();
  }

  function restore(_event: unknown, ctx: ExtensionContext): Promise<void> {
    const epoch = ++generation;
    clearRunning();
    ready = serialize(async () => {
      await finishDismissal(ctx);
      if (epoch !== generation) return;
      const entry = ctx.sessionManager
        .getBranch()
        .findLast(
          (item) =>
            item.type === "custom" && (item.customType === REVISION || item.customType === ENTRY),
        );
      if (entry?.customType === REVISION && typeof entry.data === "string") {
        const { snapshot } = await bridge(ctx, { operation: "read", revision: entry.data });
        if (!snapshot) throw new Error("Lorelum reminder revision is unavailable.");
        if (epoch === generation) reminders = new Map(snapshot);
      } else if (entry?.customType === ENTRY && Array.isArray(entry.data)) {
        await save(new Map(entry.data as [string, Reminder][]), ctx, epoch);
      } else {
        reminders = new Map();
      }
    });
    return ready;
  }

  api.on("session_start", restore);
  api.on("session_switch", restore);
  api.on("session_branch", restore);
  api.on("session_tree", restore);
  api.on("tool_call", (event, ctx) => {
    if (event.toolName !== "todo") return;
    todoCalls.add(event.toolCallId);
    // A batch can prepare a later Bash before executing its exclusive todo call.
    // Native todo must never wait for a Bash call that has not started yet.
    return serialize(() => finishDismissal(ctx));
  });
  api.on("turn_end", async (_event, ctx) => {
    clearRunning();
    await serialize(() => finishDismissal(ctx));
  });
  api.on("session_shutdown", async (_event, ctx) => {
    generation++;
    clearRunning();
    await serialize(() => finishDismissal(ctx));
  });

  api.on("tool_result", async (event, ctx) => {
    if (event.toolName !== "bash") return;
    if (dismissal?.callId === event.toolCallId) {
      await serialize(() => finishDismissal(ctx));
      return;
    }
    const lookup = running.get(event.toolCallId);
    if (!lookup) return;
    running.delete(event.toolCallId);
    const { id, reminder, capture } = lookup;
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
      const epoch = generation;
      status = await serialize(async () => {
        if (epoch !== generation || reminders.get(id) !== reminder) return status;
        const next = new Map(reminders);
        next.set(id, { ...reminder, closed: true });
        try {
          await save(next, ctx, epoch);
          return `Lorelum reminder ${id} completed.`;
        } catch {
          return `Lorelum reminder ${id} remains pending because its completion could not be saved.`;
        }
      });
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
    todoCalls.delete(event.toolCallId);
    if (event.isError) return;
    const epoch = generation;
    await ready;
    return serialize(async () => {
      if (epoch !== generation) return;
      if (recoveryRequired)
        throw new Error("Reopen this session before updating Lorelum reminders.");
      const details = event.details as TodoDetails | undefined;
      if (!details) return;
      const { op, phases } = details;
      if (op === "init" || op === "append") {
        // The append result contains the whole plan. Only submitted append items
        // identify the new tasks, whose contents are unique in the committed plan.
        const appended = op === "append" ? new Set<string>(event.input.items) : undefined;
        let next: Map<string, Reminder> | undefined;
        for (const { tasks } of phases) {
          for (const { content } of tasks) {
            if (appended && !appended.has(content)) continue;
            markers: for (const [, kind, value] of content.matchAll(
              /\[(query|get):\s*([^\]\r\n]+)\]/g,
            )) {
              const action = kind === "get" ? "get" : "query";
              const question = value.trim();
              if (!question) continue;
              for (const item of (next ?? reminders).values()) {
                if (
                  (item.action ?? "query") === action &&
                  item.question === question &&
                  (op === "init" || !item.closed)
                )
                  continue markers;
              }
              next ??= new Map(reminders);
              next.set(`P${next.size + 1}`, { action, question, closed: false });
            }
          }
        }
        if (next) await save(next, ctx, epoch);
      } else if (op !== "start" && op !== "done") {
        return;
      }

      const pending: string[] = [];
      for (const [id, { action, question, closed }] of reminders) {
        if (!closed) pending.push(`${id}: [${action ?? "query"}: ${question}]`);
      }
      if (pending.length === 0) return;
      return {
        content: [
          ...event.content,
          { type: "text", text: `Pending Lorelum reminders:\n${pending.join("\n")}` },
        ],
      };
    });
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
    return ready.then(() =>
      serialize(async () => {
        if (epoch !== generation) return { block: true, reason: "The reminder branch changed." };
        if (recoveryRequired)
          return { block: true, reason: "Reopen this session before using Lorelum reminders." };
        if (dismissal || (dismiss && (running.size || todoCalls.size))) {
          return {
            block: true,
            reason:
              "A Lorelum reminder call is already running; try the command after it finishes.",
          };
        }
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
        if ([...running.values()].some((lookup) => lookup.id === id)) {
          return {
            block: true,
            reason: `Lorelum reminder ${id} is already running. No lookup ran.`,
          };
        }
        if (!match) {
          const sessionId = ctx.sessionManager.getSessionId();
          const revision = crypto.randomUUID();
          const callId = event.toolCallId;
          const result = await bridge(ctx, {
            operation: "stage-dismiss",
            revision,
            sessionId,
            callId,
            id,
            snapshot: [...reminders],
          });
          if (!result.saved || epoch !== generation) {
            if (result.saved) await bridge(ctx, { operation: "revoke", revision });
            return { block: true, reason: "Could not bind the dismissal to the current branch." };
          }
          api.appendEntry(REVISION, revision);
          try {
            await ctx.sessionManager.ensureOnDisk();
          } catch {
            await bridge(ctx, { operation: "revoke", revision });
            return {
              block: true,
              reason: "Could not save the dismissal scope. The reminder is still pending.",
            };
          }
          if (epoch !== generation) {
            await bridge(ctx, { operation: "revoke", revision });
            return { block: true, reason: "The reminder branch changed." };
          }
          dismissal = { callId, revision };
          return {
            input: { ...event.input, command: `LORELUM_REMINDER_REVISION=${revision} ${command}` },
          };
        }
        const [, executable, action, literal] = match;
        const directory = mkdtempSync(join(tmpdir(), "lore-lookup-"));
        const output = join(directory, "result.json");
        // Foreground omp Bash uses its POSIX shell, including on Windows.
        const path = process.platform === "win32" ? output.replaceAll("\\", "/") : output;
        const quotedPath = `'${path.replaceAll("'", "'\\''")}'`;
        running.set(event.toolCallId, { id, reminder, capture: { directory, output } });
        return {
          input: {
            ...event.input,
            command: `${executable} ${action} ${literal} --json > ${quotedPath}`,
          },
        };
      }),
    );
  };
}
