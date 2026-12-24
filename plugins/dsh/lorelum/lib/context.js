// @ts-check
import { firstStderrLine, parseBridgeResponse, redactDiagnosticText } from "./bridge.js";

const CONTEXT_NAME = "lorelum:context";
const MAX_CATALOG_BYTES = 20_000;
const MAX_READ_HINTS_BYTES = 2_000;
const MAX_UPDATE_NOTICE_CHARS = 400;
const DIAGNOSTIC =
  "Lorelum Catalog was not injected; check that the installed lore CLI supports `lore hook dsh` and is on the PATH DeepSeek Harness started with, then start a new session.";

/**
 * The subset of dsh host objects this module reads.
 * @typedef {{ id: string; cwd?: string; origin?: "subagent" | "side" | "rewind" }} SessionHeader
 * @typedef {{ header: SessionHeader }} Session
 * @typedef {{ session: Session }} Agent
 * @typedef {{ name: string; text: string; interpolate?: boolean }} AssembledContext
 * @typedef {{ contexts?: AssembledContext[] }} PromptPresentation
 * @typedef {import("./bridge.js").BridgeExecutor} BridgeExecutor
 * @typedef {import("./bridge.js").BridgeRequest} BridgeRequest
 *
 * One session's context snapshot. `stale` names why the next prompt assembly must refresh it:
 * the first assembly of a session, or a committed compaction of a main session.
 * `waiters` tracks active concurrent assemblies awaiting `pending`; only when the last waiter
 * cancels is the shared CLI request aborted.
 * @typedef {{
 *   catalog?: string;
 *   hints?: string;
 *   notice?: string;
 *   stale?: "start" | "compact";
 *   generation: number;
 *   pending?: Promise<void>;
 *   controller?: AbortController;
 *   waiters: number;
 * }} SessionState
 */

/** @param {SessionState | undefined} state */
function render(state) {
  return state ? [state.notice, state.catalog, state.hints].filter(Boolean).join("\n\n") : "";
}

/** @param {unknown} error */
function redactDetail(error) {
  if (!(error instanceof Error)) return undefined;
  const trimmed = error.message.trim();
  if (trimmed.length === 0) return undefined;
  return redactDiagnosticText(trimmed).slice(0, 240);
}

/**
 * Supply Lorelum routing metadata as one dsh prompt-context snapshot per session.
 *
 * dsh evaluates `systemPrompt.context` callbacks before running the `system-prompt/assemble`
 * waterfall, so the waterfall both awaits the CLI load and updates the `lorelum:context` entry
 * in `assembly.contexts` (matching `dsh-working-directory-context`). Subsequent requests reuse
 * the cached snapshot; committed main compaction refreshes it once. Every failure is non-blocking.
 *
 * @param {any} ctx - the plugin's Cordis context (`systemPrompt` injected; `subagents`, `workingDirectory` optional).
 * @param {BridgeExecutor} execute
 */
export function registerLorelumContext(ctx, execute) {
  /** @type {Map<string, SessionState>} */
  const sessions = new Map();
  let diagnosed = false;
  let stopped = false;

  /** @param {unknown} error */
  const diagnose = (error) => {
    if (diagnosed) return;
    diagnosed = true;
    const detail = redactDetail(error);
    try {
      ctx.logger.warn(detail ? `${DIAGNOSTIC} (${detail})` : DIAGNOSTIC);
    } catch {
      // A diagnostic sink failure must not reject prompt assembly.
    }
  };

  /**
   * Subagents read hints recorded by the originating main session, never a guessed parent.
   * @param {Agent} agent
   */
  const originatingMainSessionId = (agent) => {
    try {
      const root = ctx.get("subagents")?.rootOf(agent);
      const id = root?.session.header.id;
      return typeof id === "string" && id !== agent.session.header.id ? id : undefined;
    } catch {
      return undefined;
    }
  };

  /**
   * Prefer the session's current working directory over its creation-time header when available.
   * @param {Agent} agent
   */
  const sessionCwd = (agent) => {
    try {
      const current = ctx.get("workingDirectory")?.get(agent.session);
      if (typeof current === "string" && current.length > 0) return current;
    } catch {
      // Fall back to the creation-time header cwd.
    }
    return agent.session.header.cwd ?? process.cwd();
  };

  /**
   * @param {BridgeRequest} request
   * @param {number} maxBytes
   * @param {string} cwd
   * @param {AbortSignal} signal
   */
  const read = async (request, maxBytes, cwd, signal) => {
    try {
      const execution = await execute({ cwd, signal, request });
      const response = parseBridgeResponse(execution);
      // Empty candidates and a disabled subagent Catalog are normal no-ops — unless the CLI
      // reported a degradation on stderr (for example a broken Store with opt-in Catalog on).
      const optional = request.event === "read-hints" || request.agentKind === "sub";
      if (optional && Object.keys(response).length === 0) {
        const stderrDetail = firstStderrLine(execution.stderr);
        if (request.event === "catalog" && stderrDetail !== undefined) {
          throw new Error(stderrDetail);
        }
        return {};
      }
      const context = response.additionalContext;
      if (
        typeof context !== "string" ||
        context.trim().length === 0 ||
        Buffer.byteLength(context, "utf8") > maxBytes
      ) {
        throw new Error(
          firstStderrLine(execution.stderr) ?? "No usable metadata in bridge response",
        );
      }
      if (request.event === "catalog") diagnosed = false;
      const notice = response.updateNotice;
      return typeof notice === "string" &&
        notice.trim().length > 0 &&
        notice.length <= MAX_UPDATE_NOTICE_CHARS
        ? { context, notice }
        : { context };
    } catch (error) {
      if (!signal.aborted && request.event === "catalog") diagnose(error);
      return undefined;
    }
  };

  /**
   * @param {Agent} agent
   * @param {SessionState} state
   */
  const load = async (agent, state) => {
    const reason = state.stale;
    const generation = state.generation;
    const controller = new AbortController();
    state.controller = controller;
    const { id, origin } = agent.session.header;
    const cwd = sessionCwd(agent);
    const sub = origin === "subagent";
    const hintSessionId = sub
      ? originatingMainSessionId(agent)
      : reason === "compact"
        ? id
        : undefined;
    const checkUpdates = !sub && reason === "start";
    try {
      const [catalog, hints] = await Promise.all([
        read(
          {
            event: "catalog",
            agentKind: sub ? "sub" : "main",
            ...(checkUpdates ? { sessionId: id, checkUpdates: true } : {}),
          },
          MAX_CATALOG_BYTES,
          cwd,
          controller.signal,
        ),
        hintSessionId
          ? read(
              { event: "read-hints", sessionId: hintSessionId },
              MAX_READ_HINTS_BYTES,
              cwd,
              controller.signal,
            )
          : undefined,
      ]);
      // A newer compaction, disposal, or full cancellation owns the state now; drop this result.
      if (stopped || sessions.get(id) !== state || state.generation !== generation) return;
      if (controller.signal.aborted) return;
      // A failed compaction refresh keeps the Catalog this session already had.
      if (catalog !== undefined) state.catalog = catalog.context;
      state.notice = catalog?.notice;
      state.hints = hints?.context;
      state.stale = undefined;
    } finally {
      if (sessions.get(id) === state && state.generation === generation) {
        state.pending = undefined;
        state.controller = undefined;
      }
    }
  };

  /**
   * Await a session's shared load while letting each caller react to its own cancellation signal.
   * Only when the last active waiter cancels is the shared CLI process aborted.
   * @param {Agent} agent
   * @param {SessionState} state
   * @param {AbortSignal | undefined} signal
   */
  const awaitLoad = async (agent, state, signal) => {
    if (signal?.aborted) return;
    if (state.pending === undefined) {
      state.waiters = 0;
      state.pending = load(agent, state);
    }
    const pending = state.pending;
    const controller = state.controller;
    state.waiters++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      state.waiters = Math.max(0, state.waiters - 1);
      if (state.waiters === 0 && state.controller === controller) {
        controller?.abort();
      }
    };
    if (!signal) {
      try {
        await pending;
      } finally {
        released = true;
        state.waiters = Math.max(0, state.waiters - 1);
      }
      return;
    }
    await new Promise((resolve) => {
      const onAbort = () => {
        release();
        resolve(undefined);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      pending.finally(() => {
        signal.removeEventListener("abort", onAbort);
        if (!released) {
          released = true;
          state.waiters = Math.max(0, state.waiters - 1);
        }
        resolve(undefined);
      });
    });
  };

  ctx.effect?.(() => () => {
    stopped = true;
    for (const state of sessions.values()) state.controller?.abort();
    sessions.clear();
  });

  ctx.systemPrompt.context({
    name: CONTEXT_NAME,
    order: ctx.systemPrompt.getContextOrder("PLUGIN_CLIS") + 10,
    interpolate: false,
    text: (/** @type {{ agent?: Agent }} */ { agent }) =>
      agent ? render(sessions.get(agent.session.header.id)) : "",
  });

  ctx.on(
    "system-prompt/assemble",
    async (
      /** @type {PromptPresentation} */ _assembly,
      /** @type {{ agent?: Agent; signal?: AbortSignal }} */ { agent, signal },
      /** @type {() => Promise<PromptPresentation>} */ next,
    ) => {
      /** @type {SessionState | undefined} */
      let state;
      if (!stopped && agent !== undefined) {
        const id = agent.session.header.id;
        state = sessions.get(id);
        if (state === undefined) {
          state = { stale: "start", generation: 0, waiters: 0 };
          sessions.set(id, state);
        }
        if (state.stale !== undefined) {
          await awaitLoad(agent, state, signal);
        }
      }
      const assembled = await next();
      if (!stopped && agent !== undefined && state !== undefined) {
        const entry = assembled?.contexts?.find((candidate) => candidate.name === CONTEXT_NAME);
        if (entry !== undefined) {
          entry.text = render(sessions.get(agent.session.header.id));
          entry.interpolate = false;
        }
      }
      return assembled;
    },
  );

  ctx.on(
    "session/event",
    (
      /** @type {Session} */ session,
      /** @type {{ type: string; data?: { error?: unknown } }} */ event,
    ) => {
      if (stopped || event.type !== "compaction/end" || event.data?.error !== undefined) return;
      const state = sessions.get(session.header.id);
      // Subagent snapshots are restored unchanged by dsh; only main sessions recover candidates.
      if (state === undefined || session.header.origin === "subagent") return;
      state.controller?.abort();
      state.generation++;
      state.stale = "compact";
      state.pending = undefined;
      state.controller = undefined;
      state.waiters = 0;
    },
  );

  ctx.on("agent/disposed", (/** @type {{ agent: Agent }} */ { agent }) => {
    const id = agent.session.header.id;
    sessions.get(id)?.controller?.abort();
    sessions.delete(id);
  });
}
