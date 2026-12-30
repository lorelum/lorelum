import { expect, test } from "bun:test";
import { resolveProvidersConfig } from "./providers";
import {
  DEFAULT_RERANKER_SETTINGS,
  resolveRerankerBinding,
  resolveRerankerConfig,
} from "./reranker";

test("reranker defaults to disabled opt-in targeting deepseek and deepseek-flash", () => {
  const config = resolveRerankerConfig(undefined);
  expect(config).toEqual(DEFAULT_RERANKER_SETTINGS);
  expect(config.enabled).toBe(false);
  expect(config.provider).toBe("deepseek");
  expect(config.model).toBe("deepseek-flash");
  expect(resolveRerankerBinding(config, resolveProvidersConfig(undefined))).toEqual({});
});

test("enabling reranker with defaults binds directly to built-in deepseek provider and deepseek-flash", () => {
  const providers = resolveProvidersConfig(undefined);
  const reranker = resolveRerankerConfig({ enabled: true });

  const bound = resolveRerankerBinding(reranker, providers, {
    environment: { DEEPSEEK_API_KEY: "ds-env-secret" },
  });
  expect(bound).toEqual({
    runtime: {
      enabled: true,
      providerName: "deepseek",
      providerType: "responses",
      baseUrl: "https://api.deepseek.com/v1",
      model: "deepseek-flash",
      timeoutMs: 3_000,
      candidateWidth: 15,
    },
    apiKey: "ds-env-secret",
  });
});

test("enabled reranker binds to custom named providers and rejects unknown provider references", () => {
  const providers = resolveProvidersConfig({
    "local-rerank": {
      type: "rerank",
      baseUrl: "http://127.0.0.1:8000/v1",
    },
  });

  const reranker = resolveRerankerConfig({
    enabled: true,
    provider: "local-rerank",
    model: "bge-reranker-v2-m3",
    timeoutMs: 4_000,
    candidateWidth: 12,
  });

  expect(resolveRerankerBinding(reranker, providers)).toEqual({
    runtime: {
      enabled: true,
      providerName: "local-rerank",
      providerType: "rerank",
      baseUrl: "http://127.0.0.1:8000/v1",
      model: "bge-reranker-v2-m3",
      timeoutMs: 4_000,
      candidateWidth: 12,
    },
  });

  const missingProvider = resolveRerankerConfig({
    enabled: true,
    provider: "nonexistent",
    model: "deepseek-flash",
  });
  expect(() => resolveRerankerBinding(missingProvider, providers)).toThrow();
});

test("rejects provider connection fields placed directly on reranker", () => {
  for (const invalid of [
    { enabled: false, baseUrl: "https://api.deepseek.com/v1" },
    { enabled: false, apiKeyEnv: "DEEPSEEK_API_KEY" },
    { enabled: false, apiKey: "sk-123" },
    { enabled: false, timeoutMs: 50 },
    { enabled: false, candidateWidth: 1 },
    { enabled: true, model: "   " },
  ]) {
    expect(() => resolveRerankerConfig(invalid)).toThrow();
  }
});
