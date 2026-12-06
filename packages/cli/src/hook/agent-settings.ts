import {
  ConfigError,
  configValueType,
  loadConfig,
  resolveLorelumPaths,
  type ConfigFailure,
  type ConfigReader,
  type ConfigRule,
  type ConfigSource,
  type LoadConfigOptions,
} from "@lorelum/config";

export type ShellSessionInjection = "lore-only" | "all-shell";

export interface AgentHookSettings {
  readonly shellSessionInjection: ShellSessionInjection;
  readonly shell?: "bash" | "powershell" | "cmd" | "fish";
}

export const DEFAULT_AGENT_HOOK_SETTINGS: AgentHookSettings = Object.freeze({
  shellSessionInjection: "lore-only",
});

const SHELL_SESSION_INJECTION_VALUES = ["lore-only", "all-shell"] as const;
const OMP_SHELL_VALUES = ["bash", "powershell", "cmd", "fish"] as const;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fileSource(options: LoadConfigOptions): ConfigSource {
  return {
    kind: "file",
    path: options.filePath ?? resolveLorelumPaths(options.homeDirectory).configFile,
  };
}

function failSetting(
  source: ConfigSource,
  subject: string,
  reason: Extract<ConfigFailure, { kind: "setting" }>["reason"],
  rule: ConfigRule,
  value: unknown,
): never {
  const receivedType = configValueType(value);
  throw new ConfigError({
    kind: "setting",
    source,
    subject,
    reason,
    rule,
    ...(receivedType === undefined ? {} : { receivedType }),
  });
}

/** Reads shared Agent Hook settings without changing user configuration. */
export async function loadAgentHookSettings(
  options: LoadConfigOptions = {},
  host?: "omp",
  readConfig?: ConfigReader,
): Promise<AgentHookSettings> {
  const document = await (readConfig ?? (() => loadConfig(options)))();
  if (document.agent === undefined) return DEFAULT_AGENT_HOOK_SETTINGS;
  const source = fileSource(options);
  if (!isRecord(document.agent)) {
    failSetting(
      source,
      "agent section",
      "type",
      { kind: "shape", expected: "object" },
      document.agent,
    );
  }
  const value = document.agent.shellSessionInjection;
  if (value !== undefined && value !== "lore-only" && value !== "all-shell") {
    failSetting(
      source,
      "agent.shellSessionInjection",
      "enum",
      { kind: "enum", values: SHELL_SESSION_INJECTION_VALUES },
      value,
    );
  }
  const hostSettings = host === undefined ? undefined : document.agent[host];
  if (hostSettings !== undefined && !isRecord(hostSettings)) {
    failSetting(
      source,
      `agent.${host}`,
      "type",
      { kind: "shape", expected: "object" },
      hostSettings,
    );
  }
  const shell = hostSettings?.shell;
  if (
    shell !== undefined &&
    shell !== "bash" &&
    shell !== "powershell" &&
    shell !== "cmd" &&
    shell !== "fish"
  ) {
    failSetting(
      source,
      `agent.${host}.shell`,
      "enum",
      { kind: "enum", values: OMP_SHELL_VALUES },
      shell,
    );
  }
  return Object.freeze({
    shellSessionInjection: value ?? "lore-only",
    ...(shell === undefined ? {} : { shell }),
  });
}

/** Reads only the opt-in subagent Pack metadata setting, independently of shell policy. */
export async function loadSubagentPackCatalogSetting(
  options: LoadConfigOptions = {},
  readConfig?: ConfigReader,
): Promise<boolean> {
  const document = await (readConfig ?? (() => loadConfig(options)))();
  if (document.agent === undefined) return false;
  const source = fileSource(options);
  if (!isRecord(document.agent)) {
    failSetting(
      source,
      "agent section",
      "type",
      { kind: "shape", expected: "object" },
      document.agent,
    );
  }
  const value = document.agent.subagentPackCatalog;
  if (value === undefined) return false;
  if (typeof value !== "boolean") {
    failSetting(
      source,
      "agent.subagentPackCatalog",
      "type",
      { kind: "shape", expected: "boolean" },
      value,
    );
  }
  return value;
}
