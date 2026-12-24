// @ts-check
import { firstStderrLine, parseBridgeResponse, redactDiagnosticText } from "./bridge.js";

const CONTEXT_NAME = "lorelum:context";
const MAX_CATALOG_BYTES = 20_000;
const MAX_READ_HINTS_BYTES = 2_000;
const MAX_UPDATE_NOTICE_CHARS = 400;
const CATALOG_DIAGNOSTIC =
  "Lorelum Catalog was not injected; check that the installed lore CLI supports `lore hook dsh` and is on the PATH DeepSeek Harness started with, then start a new session.";
const HINTS_DIAGNOSTIC =
  "Lorelum read-Practice hints were not injected; ensure the local Lorelum Backend is running if you expect session candidates.";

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
 * One in-flight CLI refresh shared across concurrent waiters for the same generation.
 * Keeping `waiters` on the load instance prevents unwinding waiters from an obsolete generation
 * from cancelling a newer refresh, and lets the final cancelling waiter detach immediately.
 * @typedef {{
 *   promise: Promise<void>;
 *   controller: AbortController;
 *   waiters: number;
 *   generation: number;
 * }} InFlightLoad
 *
 * One session's context snapshot. `stale` names why the next prompt assembly or model request
 * must refresh it: the first assembly of a session, or a committed compaction of a main session.
 * @typedef {{
 *   catalog?: string;
 *   hints?: string;
 *   notice?: string;
 *   stale?: "start" | "compact";
 *   generation: number;
 *   inFlight?: InFlightLoad;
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
 * waterfall, so the waterfall awaits the initial load and updates `lorelum:context` in
 * `assembly.contexts` (matching `dsh-working-directory-context`). Automatic pressure compaction
 * (`agent/pre-step`) and overflow retry compaction (`agent/request-error`) run after assembly,
 * followed by `agent/request` and synchronous `systemPrompt.refreshContext()`; refreshing stale
 * state in `agent/request` ensures the first post-compaction model request sees updated candidates.
 *
 * @param {any} ctx - the plugin's Cordis context (`systemPrompt` injected; `subagents`, `workingDirectory` optional).
 * @param {BridgeExecutor} execute
 */
export function registerLorelumContext(ctx, execute) {
  /** @type {Map<string, SessionState>} */
  const sessions = new Map();
  let diagnosedCatalog = false;
  let diagnosedHints = false;
  let stopped = false;

  /**
   * @param {"catalog" | "read-hints"} kind
   * @param {unknown} error
   */
  const diagnose = (kind, error) => {
    if (kind === "catalog") {
      if (diagnosedCatalog) return;
      diagnosedCatalog = true;
    } else {
      if (diagnosedHints) return;
      diagnosedHints = true;
    }
    const base = kind === "catalog" ? CATALOG_DIAGNOSTIC : HINTS_DIAGNOSTIC;
    const detail = redactDetail(error);
    try {
      ctx.logger.warn(detail ? `${base} (${detail})` : base);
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
   * @returns {Promise<{ ok: true; context?: string; notice?: string } | { ok: false; error: unknown }>}
   */
  const read = async (request, maxBytes, cwd, signal) => {
    try {
      const execution = await execute({ cwd, signal, request });
      const response = parseBridgeResponse(execution);
      // Empty candidates and a disabled subagent Catalog are normal no-ops — unless the CLI
      // reported a degradation on stderr (for example Backend unavailable or a broken Store).
      const optional = request.event === "read-hints" || request.agentKind === "sub";
      if (optional && Object.keys(response).length === 0) {
        const stderrDetail = firstStderrLine(execution.stderr);
        if (stderrDetail !== undefined) {
          throw new Error(stderrDetail);
        }
        return { ok: true };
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
      const notice = response.updateNotice;
      return typeof notice === "string" &&
        notice.trim().length > 0 &&
        notice.length <= MAX_UPDATE_NOTICE_CHARS
        ? { ok: true, context, notice }
        : { ok: true, context };
    } catch (error) {
      return { ok: false, error };
    }
  };

  /**
   * @param {Agent} agent
   * @param {SessionState} state
   * @param {InFlightLoad} inFlight
   */
  const load = async (agent, state, inFlight) => {
    const reason = state.stale;
    const { controller, generation } = inFlight;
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
      if (!controller.signal.aborted) {
        if (catalog.ok) {
          if (catalog.context !== undefined) diagnosedCatalog = false;
          if (hints !== undefined) {
            if (hints.ok) diagnosedHints = false;
            else diagnose("read-hints", hints.error);
          }
        } else {
          // A shared CLI/bridge outage fails Catalog too; diagnose once instead of blaming Backend.
          diagnose("catalog", catalog.error);
        }
      }
      // A newer compaction, disposal, or full cancellation owns the state now; drop this result.
      if (stopped || sessions.get(id) !== state || state.generation !== generation) return;
      if (controller.signal.aborted) return;
      // A failed compaction refresh keeps the Catalog this session already had.
      if (catalog.ok) state.catalog = catalog.context;
      state.notice = catalog.ok ? catalog.notice : undefined;
      state.hints = hints?.ok ? hints.context : undefined;
      state.stale = undefined;
    } finally {
      if (sessions.get(id) === state && state.inFlight === inFlight) {
        state.inFlight = undefined;
      }
    }
  };

  /**
   * Await a session's shared load while letting each caller react to its own cancellation signal.
   * Only when the last active waiter cancels is the shared CLI process aborted and detached.
   * @param {Agent} agent
   * @param {SessionState} state
   * @param {AbortSignal | undefined} signal
   */
  const awaitLoad = async (agent, state, signal) => {
    if (signal?.aborted) return;
    let inFlight = state.inFlight;
    if (inFlight === undefined) {
      /** @type {InFlightLoad} */
      const created = {
        promise: Promise.resolve(),
        controller: new AbortController(),
        waiters: 0,
        generation: state.generation,
      };
      state.inFlight = created;
      created.promise = load(agent, state, created);
      inFlight = created;
    }
    const current = inFlight;
    current.waiters++;
    let released = false;
    /** @param {boolean} aborted */
    const release = (aborted) => {
      if (released) return;
      released = true;
      current.waiters = Math.max(0, current.waiters - 1);
      if (aborted && current.waiters === 0) {
        if (state.inFlight === current) {
          state.inFlight = undefined;
          state.generation++;
        }
        current.controller.abort();
      }
    };
    if (!signal) {
      try {
        await current.promise;
      } finally {
        release(false);
      }
      return;
    }
    await new Promise((resolve) => {
      const onAbort = () => {
        release(true);
        resolve(undefined);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) {
        signal.removeEventListener("abort", onAbort);
        onAbort();
        return;
      }
      current.promise.finally(() => {
        signal.removeEventListener("abort", onAbort);
        release(false);
        resolve(undefined);
      });
    });
  };

  ctx.effect?.(() => () => {
    stopped = true;
    for (const state of sessions.values()) state.inFlight?.controller.abort();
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
          state = { stale: "start", generation: 0 };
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
    "agent/request",
    async (
      /** @type {{ agent?: Agent; signal?: AbortSignal }} */ { agent, signal },
      /** @type {() => Promise<unknown>} */ next,
    ) => {
      if (!stopped && agent !== undefined) {
        const state = sessions.get(agent.session.header.id);
        if (state?.stale !== undefined) {
          await awaitLoad(agent, state, signal);
        }
      }
      return next();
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
      const previous = state.inFlight;
      state.generation++;
      state.stale = "compact";
      state.inFlight = undefined;
      previous?.controller.abort();
    },
  );

  ctx.on("agent/disposed", (/** @type {{ agent: Agent }} */ { agent }) => {
    const id = agent.session.header.id;
    sessions.get(id)?.inFlight?.controller.abort();
    sessions.delete(id);
  });
}
