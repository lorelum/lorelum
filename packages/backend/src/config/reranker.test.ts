import { expect, test } from "bun:test";
import {
  DEFAULT_RERANKER_SETTINGS,
  resolveRerankerApiKey,
  resolveRerankerConfig,
  stripRerankerSecrets,
} from "./reranker";

test("reranker defaults to disabled opt-in configuration without requiring endpoint fields", () => {
  const config = resolveRerankerConfig(undefined);
  expect(config).toEqual(DEFAULT_RERANKER_SETTINGS);
  expect(config.enabled).toBe(false);
  expect(config.provider).toBe("responses");
  expect(resolveRerankerApiKey(config, { OPENAI_API_KEY: "secret" })).toBeUndefined();
});

test("enabled reranker requires baseUrl and model and accepts HTTPS or loopback HTTP endpoints", () => {
  expect(() => resolveRerankerConfig({ enabled: true, model: "gpt-4o-mini" })).toThrow();
  expect(() =>
    resolveRerankerConfig({ enabled: true, baseUrl: "https://api.openai.com/v1" }),
  ).toThrow();

  const remote = resolveRerankerConfig({
    enabled: true,
    provider: "responses",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    apiKeyEnv: "OPENAI_API_KEY",
    timeoutMs: 12_000,
    candidateWidth: 12,
  });
  expect(remote).toMatchObject({
    enabled: true,
    provider: "responses",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    apiKeyEnv: "OPENAI_API_KEY",
    timeoutMs: 12_000,
    candidateWidth: 12,
  });

  const localHttp = resolveRerankerConfig({
    enabled: true,
    provider: "rerank",
    baseUrl: "http://127.0.0.1:8000/v1",
    model: "bge-reranker-v2-m3",
  });
  expect(localHttp.baseUrl).toBe("http://127.0.0.1:8000/v1");

  const ipv6Loopback = resolveRerankerConfig({
    enabled: true,
    baseUrl: "http://[::1]:11434/v1",
    model: "qwen3",
  });
  expect(ipv6Loopback.baseUrl).toBe("http://[::1]:11434/v1");
});

test("rejects non-loopback HTTP, credentials in URL, unknown keys, and internal env prefixes", () => {
  for (const invalid of [
    { enabled: true, baseUrl: "http://api.example.com/v1", model: "m" },
    { enabled: true, baseUrl: "https://user:pass@api.example.com/v1", model: "m" },
    { enabled: true, baseUrl: "https://api.example.com/v1?x=1", model: "m" },
    { enabled: true, baseUrl: "https://api.example.com/v1#frag", model: "m" },
    { enabled: false, provider: "unknown" },
    { enabled: false, apiKeyEnv: "LORELUM_BACKEND_INSTANCE" },
    { enabled: false, apiKeyEnv: "lowercase_env" },
    { enabled: false, extraField: true },
    { enabled: false, timeoutMs: 50 },
    { enabled: false, candidateWidth: 1 },
  ]) {
    expect(() => resolveRerankerConfig(invalid)).toThrow();
  }
});

test("resolves apiKeyEnv ahead of inline apiKey and strips inline secrets for persistence", () => {
  const config = resolveRerankerConfig({
    enabled: true,
    baseUrl: "https://api.example.com/v1",
    model: "gpt-4o-mini",
    apiKeyEnv: "CUSTOM_KEY",
    apiKey: "inline-secret",
  });
  expect(resolveRerankerApiKey(config, { CUSTOM_KEY: "env-secret" })).toBe("env-secret");
  expect(resolveRerankerApiKey(config, {})).toBe("inline-secret");

  const stripped = stripRerankerSecrets(config);
  expect(stripped.apiKey).toBeUndefined();
  expect(stripped.apiKeyEnv).toBe("CUSTOM_KEY");
  expect(JSON.stringify(stripped)).not.toContain("inline-secret");
});
