import { expect, test } from "bun:test";
import {
  DEFAULT_DEEPSEEK_PROVIDER,
  DEFAULT_PROVIDER_NAME,
  resolveProviderApiKey,
  resolveProvidersConfig,
  stripProviderSecrets,
} from "./providers";

test("providers includes the built-in deepseek preset and validates custom HTTPS or loopback HTTP endpoints", () => {
  expect(resolveProvidersConfig(undefined)).toEqual({
    [DEFAULT_PROVIDER_NAME]: DEFAULT_DEEPSEEK_PROVIDER,
  });

  const resolved = resolveProvidersConfig({
    deepseek: {
      apiKey: "inline-deepseek-key",
    },
    openai: {
      baseUrl: "https://api.openai.com/v1",
      apiKeyEnv: "OPENAI_API_KEY",
    },
    "local-vllm": {
      type: "rerank",
      baseUrl: "http://127.0.0.1:8000/v1",
    },
    ipv6_local: {
      type: "responses",
      baseUrl: "http://[::1]:11434/v1",
    },
  });

  expect(resolved.deepseek).toEqual({
    type: "responses",
    baseUrl: "https://api.deepseek.com/v1",
    apiKeyEnv: "DEEPSEEK_API_KEY",
    apiKey: "inline-deepseek-key",
  });
  expect(resolved.openai).toEqual({
    type: "responses",
    baseUrl: "https://api.openai.com/v1",
    apiKeyEnv: "OPENAI_API_KEY",
  });
  expect(resolved["local-vllm"]).toEqual({
    type: "rerank",
    baseUrl: "http://127.0.0.1:8000/v1",
  });
  expect(resolved.ipv6_local?.baseUrl).toBe("http://[::1]:11434/v1");
});

test("rejects invalid provider names, non-loopback HTTP, URL credentials, unknown keys, and internal env prefixes", () => {
  for (const invalid of [
    { bad: { baseUrl: "http://api.example.com/v1" } },
    { bad: { baseUrl: "https://user:pass@api.example.com/v1" } },
    { bad: { baseUrl: "https://api.example.com/v1?q=1" } },
    { bad: { baseUrl: "https://api.example.com/v1#frag" } },
    { bad: { type: "unknown", baseUrl: "https://api.example.com/v1" } },
    { bad: { baseUrl: "https://api.example.com/v1", apiKeyEnv: "LORELUM_BACKEND_INSTANCE" } },
    { bad: { baseUrl: "https://api.example.com/v1", apiKeyEnv: "lowercase" } },
    { bad: { baseUrl: "https://api.example.com/v1", extra: true } },
    { "bad name": { baseUrl: "https://api.example.com/v1" } },
    { deepseek: "not-an-object" },
  ]) {
    expect(() => resolveProvidersConfig(invalid)).toThrow();
  }
});

test("resolves apiKeyEnv ahead of inline apiKey and strips inline secrets", () => {
  const providers = resolveProvidersConfig({
    custom: {
      type: "responses",
      baseUrl: "https://api.example.com/v1",
      apiKeyEnv: "CUSTOM_KEY",
      apiKey: "inline-secret",
    },
  });
  const custom = providers.custom!;
  expect(resolveProviderApiKey(custom, { CUSTOM_KEY: "env-secret" })).toBe("env-secret");
  expect(resolveProviderApiKey(custom, {})).toBe("inline-secret");

  const stripped = stripProviderSecrets(custom);
  expect(stripped.apiKey).toBeUndefined();
  expect(stripped.apiKeyEnv).toBe("CUSTOM_KEY");
  expect(JSON.stringify(stripped)).not.toContain("inline-secret");
});
