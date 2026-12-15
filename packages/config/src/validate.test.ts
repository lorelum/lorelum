import { describe, expect, test } from "bun:test";

import { ConfigError } from "./failure";
import { DEFAULT_VALIDATE_SETTINGS, loadValidateSettings } from "./validate";

describe("loadValidateSettings", () => {
  test("defaults warnBroadTriggerPaths to true when omitted", async () => {
    expect(await loadValidateSettings({}, async () => ({}))).toEqual(DEFAULT_VALIDATE_SETTINGS);
    expect(await loadValidateSettings({}, async () => ({ validate: {} }))).toEqual({
      warnBroadTriggerPaths: true,
    });
  });

  test("reads explicit boolean warnBroadTriggerPaths", async () => {
    expect(
      await loadValidateSettings({}, async () => ({
        validate: { warnBroadTriggerPaths: false },
      })),
    ).toEqual({ warnBroadTriggerPaths: false });
  });

  test("rejects non-object section, non-boolean setting, and unknown keys with ConfigError", async () => {
    await expect(
      loadValidateSettings({}, async () => ({ validate: "yes" })),
    ).rejects.toBeInstanceOf(ConfigError);

    await expect(
      loadValidateSettings({}, async () => ({
        validate: { warnBroadTriggerPaths: "false" },
      })),
    ).rejects.toMatchObject({
      failure: {
        kind: "setting",
        subject: "validate.warnBroadTriggerPaths",
        reason: "type",
      },
    });

    await expect(
      loadValidateSettings({}, async () => ({
        validate: { extraFlag: true },
      })),
    ).rejects.toMatchObject({
      failure: {
        kind: "setting",
        subject: "validate.extraFlag",
        reason: "unknown-key",
      },
    });
  });
});
