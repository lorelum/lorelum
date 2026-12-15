import { ConfigError, configValueType, type ConfigSource } from "./failure";
import { loadConfig, type ConfigReader, type LoadConfigOptions } from "./document/load";
import { resolveLorelumPaths } from "./paths/lorelum";

export interface ValidateSettings {
  readonly warnBroadTriggerPaths: boolean;
}

export const DEFAULT_VALIDATE_SETTINGS: ValidateSettings = Object.freeze({
  warnBroadTriggerPaths: true,
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function configSource(options: LoadConfigOptions): ConfigSource {
  return {
    kind: "file",
    path: options.filePath ?? resolveLorelumPaths(options.homeDirectory).configFile,
  };
}

function invalid(failure: Extract<ConfigError["failure"], { kind: "setting" }>): never {
  throw new ConfigError(failure);
}

/** Reads and validates only the `validate` section; other consumer-owned sections remain untouched. */
export async function loadValidateSettings(
  options: LoadConfigOptions = {},
  readConfig?: ConfigReader,
): Promise<ValidateSettings> {
  const document = await (readConfig === undefined ? loadConfig(options) : readConfig());
  const validate = document.validate;
  if (validate === undefined) return DEFAULT_VALIDATE_SETTINGS;
  if (!isRecord(validate)) {
    const type = configValueType(validate);
    invalid({
      kind: "setting",
      source: configSource(options),
      subject: "validate",
      reason: "type",
      rule: { kind: "shape", expected: "object" },
      ...(type === undefined ? {} : { receivedType: type }),
    });
  }

  for (const key of Object.keys(validate)) {
    if (key !== "warnBroadTriggerPaths") {
      invalid({
        kind: "setting",
        source: configSource(options),
        subject: `validate.${key}`,
        reason: "unknown-key",
      });
    }
  }

  const warnBroadTriggerPaths = validate.warnBroadTriggerPaths;
  if (warnBroadTriggerPaths === undefined) return DEFAULT_VALIDATE_SETTINGS;
  if (typeof warnBroadTriggerPaths !== "boolean") {
    const type = configValueType(warnBroadTriggerPaths);
    invalid({
      kind: "setting",
      source: configSource(options),
      subject: "validate.warnBroadTriggerPaths",
      reason: "type",
      rule: { kind: "shape", expected: "boolean" },
      ...(type === undefined ? {} : { receivedType: type }),
    });
  }

  return Object.freeze({ warnBroadTriggerPaths });
}
