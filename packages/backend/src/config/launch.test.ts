import { expect, test } from "bun:test";
import {
  consumeDaemonLaunch,
  consumeDaemonRerankerLaunch,
  daemonEnvironment,
  hasDaemonLaunchEnvironment,
  platformEnvironment,
} from "./launch";
import { resolveProvidersConfig } from "./providers";
import { resolveRerankerBinding, resolveRerankerConfig } from "./reranker";

test("private launch values are validated and consumed separately from user settings", () => {
  const launch = {
    runtimeDirectory: "/tmp/lorelum-runtime",
    instanceId: "12345678-1234-4234-8234-123456789012",
    port: 26186,
  };
  const environment = daemonEnvironment(launch, {
    PATH: "/bin",
    API_TOKEN: "private",
    LORELUM_BACKEND_REQUEST_TIMEOUT_MS: "10",
  });
  expect(environment.API_TOKEN).toBeUndefined();
  expect(environment.LORELUM_BACKEND_REQUEST_TIMEOUT_MS).toBeUndefined();
  expect(hasDaemonLaunchEnvironment(environment)).toBe(true);
  expect(consumeDaemonLaunch(environment)).toEqual(launch);
  expect(hasDaemonLaunchEnvironment(environment)).toBe(false);
  expect(environment.PATH).toBe("/bin");
  expect(consumeDaemonRerankerLaunch(environment)).toEqual({});

  const providers = resolveProvidersConfig({
    deepseek: {
      apiKey: "sk-inline-must-not-leak-in-config-json",
    },
  });
  const bound = resolveRerankerBinding(resolveRerankerConfig({ enabled: true }), providers, {
    environment: {},
  });
  const withRerankerSecret = daemonEnvironment(
    launch,
    { PATH: "/bin", UNRELATED_SECRET: "nope" },
    {
      ...(bound.runtime === undefined ? {} : { reranker: bound.runtime }),
      ...(bound.apiKey === undefined ? {} : { rerankerApiKey: bound.apiKey }),
    },
  );
  expect(withRerankerSecret.UNRELATED_SECRET).toBeUndefined();
  expect(withRerankerSecret.LORELUM_BACKEND_RERANKER_CONFIG).not.toContain(
    "sk-inline-must-not-leak-in-config-json",
  );
  const consumed = consumeDaemonRerankerLaunch(withRerankerSecret);
  expect(consumed.runtime).toEqual({
    enabled: true,
    providerName: "deepseek",
    providerType: "responses",
    baseUrl: "https://api.deepseek.com/v1",
    model: "deepseek-flash",
    timeoutMs: 3_000,
    candidateWidth: 15,
  });
  expect(consumed.apiKey).toBe("sk-inline-must-not-leak-in-config-json");
  expect(consumeDaemonRerankerLaunch(withRerankerSecret)).toEqual({});
});

test("invalid private launch is rejected", () => {
  expect(() => consumeDaemonLaunch({ LORELUM_BACKEND_DIRECTORY: "relative" })).toThrow();
  expect(platformEnvironment({ HOME: "/tmp/home", AUTH_TOKEN: "private" })).toEqual({
    HOME: "/tmp/home",
  });
});

test("platform environment keeps the required Windows values", () => {
  expect(
    platformEnvironment({
      SystemRoot: "C:\\Windows",
      WINDIR: "C:\\Windows",
      TEMP: "C:\\Temp",
      TMP: "C:\\Temp",
      USERPROFILE: "C:\\Users\\test",
      LOCALAPPDATA: "C:\\Users\\test\\AppData\\Local",
      API_TOKEN: "private",
    }),
  ).toEqual({
    SystemRoot: "C:\\Windows",
    WINDIR: "C:\\Windows",
    TEMP: "C:\\Temp",
    TMP: "C:\\Temp",
    USERPROFILE: "C:\\Users\\test",
    LOCALAPPDATA: "C:\\Users\\test\\AppData\\Local",
  });
});

test("platform environment forwards supported LORE_EMBED_DEVICE overrides including cuda", () => {
  expect(platformEnvironment({ LORE_EMBED_DEVICE: "cuda" })).toEqual({
    LORE_EMBED_DEVICE: "cuda",
  });
  expect(platformEnvironment({ LORE_EMBED_DEVICE: "vulkan" })).toEqual({});
});
