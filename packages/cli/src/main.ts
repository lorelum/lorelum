#!/usr/bin/env bun

import {
  loadConfig,
  resolveLoggingSettings,
  type ConfigDocument,
  type ConfigReader,
} from "@lorelum/config";
import {
  createTraceId,
  noopEmitter,
  type LogContext,
  type Logger as LocalLogger,
  type TraceId,
} from "@lorelum/log";
import type { CliRuntime } from "./create-program.js";
import type { HookServiceOverrides } from "./hook/command.js";
import { extractHookPayloadMeta, parseHookInvocation } from "./hook/parse-invocation.js";
import type { HookHost, HookRunResult, JsonObject, TextInput } from "./hook/types.js";
import type { OutputWriter } from "./output/protocol.js";
import type { OutputFormat } from "./output/render.js";
import type { CommandDefinition, KnownCommand } from "./registry.js";
import type { LogLevel } from "./runtime/logger.js";
import { sessionRefFromEnvironment } from "./runtime/session-ref.js";
import type { AutoUpdateService } from "./update/auto-check.js";

export interface RunOptions {
  /** Complete registry replacement; omit to use the immutable built-in `commandRegistry`. */
  registry?: readonly CommandDefinition[];
  /** Prebuilt runtime override; omit to use the process stderr-backed runtime. */
  runtime?: CliRuntime;
  /** Override input for Hooks and omp's literal lookup operand. */
  stdin?: TextInput;
  /** Override shared dependencies at the Hook composition boundary. */
  hookServices?: Partial<HookServiceOverrides>;
  stderr?: OutputWriter;
  stdout?: OutputWriter;
  /** Source-test override; production calls always create a fresh invocation trace. */
  traceId?: TraceId;
  /** Source-test override for a private, disposable managed log root. */
  logDirectory?: string;
  /** Local update sidecar override; no network request runs in this process. */
  autoUpdate?: AutoUpdateService;
  /** Source-test override for command-local Agent session association. */
  environment?: Readonly<Record<string, string | undefined>>;
}

function isSimpleVersionInvocation(arguments_: readonly string[]): OutputFormat | undefined {
  if (arguments_.length === 1 && (arguments_[0] === "--version" || arguments_[0] === "-V")) {
    return "text";
  }
  if (arguments_.length === 2) {
    const [a, b] = arguments_;
    if (
      (a === "--json" && (b === "--version" || b === "-V")) ||
      ((a === "--version" || a === "-V") && b === "--json")
    ) {
      return "json";
    }
  }
  return undefined;
}

interface BufferedHookEvent {
  readonly level: "warn" | "error";
  readonly message: string;
  readonly context?: LogContext;
  readonly error?: unknown;
}

function createBufferedHookLogger(
  host: HookHost,
  events: BufferedHookEvent[],
  baseContext: LogContext = {},
): LocalLogger {
  return {
    source: `hook.${host}`,
    level: "info",
    debug() {},
    info() {},
    warn(message, context, error) {
      events.push({
        level: "warn",
        message,
        context: context === undefined ? baseContext : { ...baseContext, ...context },
        error,
      });
    },
    error(message, context, error) {
      events.push({
        level: "error",
        message,
        context: context === undefined ? baseContext : { ...baseContext, ...context },
        error,
      });
    },
    with(extra) {
      return createBufferedHookLogger(host, events, { ...baseContext, ...extra });
    },
  };
}

function isMeaningfulHookResponse(host: HookHost, response: JsonObject): boolean {
  const keys = Object.keys(response);
  if (keys.length === 0) return false;
  // Antigravity PreToolUse must return `{ decision: "allow" }` on no-op calls.
  if (host === "agy" && keys.length === 1 && response.decision === "allow") return false;
  return true;
}

/** Executes one argv invocation and owns its single protocol response and exit code. */
export async function run(arguments_: string[], options: RunOptions = {}): Promise<number> {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const traceId = options.traceId ?? createTraceId();

  // Fast path: Hooks never need Commander, CLI command registry, or Engine/Format unless triggered.
  const hook = parseHookInvocation(arguments_);
  if (hook !== undefined) {
    const startedAt = Date.now();
    let serialized: string | undefined;
    let stdinError: unknown;
    try {
      serialized = await (options.stdin ?? standardInput).text();
    } catch (error) {
      stdinError = error;
    }
    let parsedPayload: unknown;
    if (serialized !== undefined) {
      try {
        parsedPayload = JSON.parse(serialized);
      } catch {
        parsedPayload = undefined;
      }
    }
    const meta = extractHookPayloadMeta(hook.host, parsedPayload);
    let configDocument: Promise<ConfigDocument> | undefined;
    const readConfig: ConfigReader = () => (configDocument ??= loadConfig());
    const logging = await resolveLoggingSettings({ debug: hook.debug ?? false, readConfig });
    const persist =
      (options.stdout === undefined && options.stderr === undefined) ||
      options.logDirectory !== undefined;
    const eagerLogging =
      logging.effectiveLevel === "debug" ||
      logging.kind === "fallback" ||
      options.logDirectory !== undefined;

    const [{ createHookEndpoint }, { runHook }, logRuntimeModule] = await Promise.all([
      import("./hook/command.js"),
      import("./hook/runner.js"),
      eagerLogging ? import("./log/runtime.js") : Promise.resolve(undefined),
    ]);
    let runtime =
      eagerLogging && logRuntimeModule !== undefined
        ? await logRuntimeModule.createProcessLogRuntime(stderr, traceId, {
            debug: hook.debug ?? false,
            source: "hook",
            host: hook.host,
            ...(meta.session === undefined ? {} : { session: meta.session }),
            ...(options.logDirectory === undefined ? {} : { rootDirectory: options.logDirectory }),
            persist,
            readConfig,
          })
        : undefined;

    const bufferedEvents: BufferedHookEvent[] = [];
    const hookLogger = runtime?.log ?? createBufferedHookLogger(hook.host, bufferedEvents);

    let runResult: HookRunResult | undefined;
    try {
      const endpoint = await createHookEndpoint(
        hook.host,
        options.hookServices,
        hook.storeRoot,
        hookLogger,
        readConfig,
      );
      const hookStdin: TextInput =
        stdinError !== undefined
          ? { text: () => Promise.reject(stdinError) }
          : { text: async () => serialized ?? "" };
      const exitCode = await runHook(endpoint, {
        host: hook.host,
        stdin: hookStdin,
        stdout,
        stderr,
        ...(runtime === undefined ? {} : { log: runtime.log }),
        onResult(result) {
          runResult = result;
        },
      });
      const hasAction =
        runResult !== undefined &&
        !runResult.degraded &&
        isMeaningfulHookResponse(hook.host, runResult.response);
      const meaningful = bufferedEvents.length > 0 || runResult?.degraded === true || hasAction;
      if (meaningful && (persist || runtime !== undefined)) {
        if (runtime === undefined) {
          const { createProcessLogRuntime } = await import("./log/runtime.js");
          runtime = await createProcessLogRuntime(stderr, traceId, {
            debug: hook.debug ?? false,
            source: "hook",
            host: hook.host,
            ...(meta.session === undefined ? {} : { session: meta.session }),
            ...(options.logDirectory === undefined ? {} : { rootDirectory: options.logDirectory }),
            persist,
            readConfig,
          });
          for (const event of bufferedEvents) {
            runtime.log[event.level](event.message, event.context, event.error);
          }
          if (runResult?.degraded) {
            runtime.log.error(
              "hook.degraded",
              {
                host: hook.host,
                ...(meta.event === undefined ? {} : { event: meta.event }),
                durationMs: Date.now() - startedAt,
              },
              runResult.error,
            );
          }
        }
        if (hasAction) {
          runtime.log.info("hook.completed", {
            ...(meta.event === undefined ? {} : { event: meta.event }),
            durationMs: Date.now() - startedAt,
          });
        }
      }
      return exitCode;
    } finally {
      await runtime?.flush();
    }
  }

  // Fast path: plain `--version` / `-V` skips loading the 42-command registry, Commander, and Engine.
  const simpleVersionFormat =
    options.registry === undefined &&
    options.runtime === undefined &&
    options.logDirectory === undefined
      ? isSimpleVersionInvocation(arguments_)
      : undefined;
  if (simpleVersionFormat !== undefined) {
    const [{ createVersionData }, { renderResult }, { renderVersionText }] = await Promise.all([
      import("./version.js"),
      import("./output/render.js"),
      import("./output/presentation.js"),
    ]);
    renderResult(stdout, simpleVersionFormat, {
      kind: "success",
      command: "version",
      data: await createVersionData(import.meta.path),
      textRenderer: renderVersionText,
      diagnostics: { traceId },
    });
    return 0;
  }

  const [
    { commandHelpInvocation, commandShellPath },
    { writeHelpResponse },
    { resolveOutputFormat },
    { renderResult },
    { commandRegistry, discoveryCommandName, rootCommand, snapshotCommandDefinitions },
    { invalidInvocationError, toVisibleCliError },
    { configurationFailureFrom },
  ] = await Promise.all([
    import("./command-path.js"),
    import("./help/render.js"),
    import("./output/format-selection.js"),
    import("./output/render.js"),
    import("./registry.js"),
    import("./runtime/errors.js"),
    import("./runtime/config-failure.js"),
  ]);

  const invocationId = crypto.randomUUID();
  const startedAt = Date.now();
  let command: KnownCommand | "unknown" = "unknown";
  let commandExitCode: 0 | 1 = 0;
  let outputFormat: OutputFormat = "text";
  let visibleErrorCodes = rootCommand.errorCodes;

  const definitions =
    options.registry === undefined ? commandRegistry : snapshotCommandDefinitions(options.registry);
  const selection = resolveOutputFormat(arguments_, definitions);
  const isStaticReadOnly =
    selection.canShortCircuitHelp ||
    selection.helpRequested ||
    selection.response?.command === "version" ||
    (selection.definition === rootCommand &&
      selection.format === "text" &&
      arguments_.length === 0);
  const shouldPersist =
    ((options.stdout === undefined && options.stderr === undefined) ||
      options.logDirectory !== undefined) &&
    (!isStaticReadOnly || selection.debugRequested);

  const session = sessionRefFromEnvironment(options.environment ?? process.env);
  const processRuntime =
    options.runtime === undefined
      ? await (
          await import("./log/runtime.js")
        ).createProcessLogRuntime(stderr, traceId, {
          debug: selection.debugRequested,
          ...(session === undefined ? {} : { session }),
          ...(options.logDirectory === undefined ? {} : { rootDirectory: options.logDirectory }),
          persist: shouldPersist,
        })
      : undefined;
  const runtime = options.runtime ?? processRuntime!;
  const diagnostics = runtime.diagnostics ?? noopEmitter;
  if (selection.debugRequested) runtime.log?.debug("command.debug-enabled", { invocationId });

  try {
    if (selection.definition !== rootCommand || selection.response !== undefined) {
      command = selection.commandName as KnownCommand | "unknown";
    }
    outputFormat = selection.format;
    visibleErrorCodes = selection.definition?.errorCodes ?? rootCommand.errorCodes;
    if (selection.groupJsonRequested && selection.helpTarget?.kind === "group") {
      throw invalidInvocationError(
        `lore ${commandShellPath(selection.helpTarget.prefix)} is a command group with no JSON contract. Run ${commandHelpInvocation(selection.helpTarget.prefix)} to list subcommands, or lore describe --json for all commands.`,
      );
    }
    if (selection.canShortCircuitHelp && selection.helpTarget !== undefined) {
      if (selection.logLevel !== undefined) runtime.logger.setLevel(selection.logLevel as LogLevel);
      if (selection.helpTarget.kind === "root" || selection.helpTarget.kind === "group") {
        command = discoveryCommandName;
      }
      writeHelpResponse(stdout, outputFormat, selection.helpTarget, definitions, traceId);
    } else {
      const { createProgram } = await import("./create-program.js");
      const program = createProgram(
        runtime,
        stdout,
        {
          selectCommand(definition) {
            command = definition.name as KnownCommand;
            visibleErrorCodes = definition.errorCodes;
          },
          setExitCode(exitCode) {
            commandExitCode = exitCode;
          },
          async updateNotice(name, format, commandOptions) {
            if (format !== "text") return undefined;
            if (!agentUpdateCommands.has(name)) return undefined;
            // Use the parsed option so keyword never enters the automatic sidecar.
            if (name === "query" && commandOptions.mode === "keyword") return undefined;
            if (session === undefined) return undefined;
            const autoUpdate =
              options.autoUpdate ??
              (await import("./update/auto-check.js")).createAutoUpdateService(
                runtime.readConfig === undefined ? {} : { readConfig: runtime.readConfig },
              );
            return autoUpdate.poll(true);
          },
        },
        definitions,
        outputFormat,
        traceId,
      );
      // Omp pipes its approved literal through stdin so the Windows .cmd shim
      // sees only fixed arguments. Parse the text as one positional, even when
      // it begins with a CLI option. Ordinary query/get never consume stdin.
      const boundLookup =
        (command === "query" || command === "get") &&
        arguments_.at(-3) === command &&
        arguments_.at(-2) === "--json" &&
        arguments_.at(-1) === "--omp-reminder-stdin" &&
        !!(options.environment ?? process.env).PI_TOOL_CALL_ID;
      const argv = boundLookup
        ? [...arguments_.slice(0, -1), "--", await (options.stdin ?? standardInput).text()]
        : arguments_;
      await program.parseAsync(argv, { from: "user" });
    }
    diagnostics.emit({
      time: new Date().toISOString(),
      level: "info",
      component: "cli",
      event: "cli.command.completed",
      traceId,
      invocationId,
      command,
      durationMs: Date.now() - startedAt,
      exitCode: commandExitCode,
    });
    await processRuntime?.flush();
    return commandExitCode;
  } catch (error) {
    const cliError = toVisibleCliError(error, visibleErrorCodes, command);
    diagnostics.emit({
      time: new Date().toISOString(),
      level: "info",
      component: "cli",
      event: "cli.command.completed",
      traceId,
      invocationId,
      command,
      durationMs: Date.now() - startedAt,
      exitCode: cliError.exitCode,
      code: cliError.code,
    });
    runtime.log?.error(
      "command.failed",
      {
        invocationId,
        command,
        durationMs: Date.now() - startedAt,
        exitCode: cliError.exitCode,
        code: cliError.code,
      },
      error,
    );
    await processRuntime?.flush({
      terminalConfigFailure:
        cliError.code === "runtime.unexpected" ? undefined : configurationFailureFrom(error),
    });
    renderResult(outputFormat === "json" ? stdout : stderr, outputFormat, {
      kind: "failure",
      command,
      code: cliError.code,
      message: cliError.message,
      ...(cliError.resource === undefined ? {} : { resource: cliError.resource }),
      diagnostics: { traceId },
    });
    return cliError.exitCode;
  }
}

const standardInput: TextInput = {
  text: () => Bun.stdin.text(),
};

const agentUpdateCommands: ReadonlySet<string> = new Set(["query", "get", "pack.list"]);

function hasDaemonLaunchEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return (
    Boolean(env.LORELUM_BACKEND_DIRECTORY) &&
    Boolean(env.LORELUM_BACKEND_INSTANCE) &&
    Boolean(env.LORELUM_BACKEND_PORT)
  );
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args[0] === "--internal-update-check") {
    const { runAutoUpdateWorker } = await import("./update/auto-check.js");
    await runAutoUpdateWorker(args);
  } else if (isInternalBackendDaemonLaunch(args)) {
    const [{ currentBuildInfo }, { runBackendDaemon }, { toolVersion }] = await Promise.all([
      import("@lorelum/backend/control"),
      import("@lorelum/backend/daemon"),
      import("./output/protocol.js"),
    ]);
    await runBackendDaemon({ build: await currentBuildInfo(import.meta.path, toolVersion) });
  } else {
    process.exitCode = await run(args);
  }
}

export function isInternalBackendServeInvocation(args: readonly string[]): boolean {
  return args.length === 1 && args[0] === "--internal-backend-serve";
}

export function isInternalBackendDaemonLaunch(
  args: readonly string[],
  environment?: Readonly<Record<string, string | undefined>>,
): boolean {
  return isInternalBackendServeInvocation(args) && hasDaemonLaunchEnv(environment);
}
