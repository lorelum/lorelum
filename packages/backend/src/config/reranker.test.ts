import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  DEFAULT_RERANKER_DOWNLOAD_URL,
  DEFAULT_RERANKER_SETTINGS,
  resolveRerankerConfig,
} from "./reranker";

test("resolveRerankerConfig applies defaults and user cache directory", () => {
  const home = process.platform === "win32" ? "C:\\Users\\tester" : "/home/tester";
  const resolved = resolveRerankerConfig(undefined, home);
  expect(resolved.enabled).toBe(DEFAULT_RERANKER_SETTINGS.enabled);
  expect(resolved.threads).toBe(DEFAULT_RERANKER_SETTINGS.threads);
  expect(resolved.timeoutMs).toBe(DEFAULT_RERANKER_SETTINGS.timeoutMs);
  expect(resolved.cacheDirectory).toBe(join(home, ".lorelum", "models"));
  expect(resolved.download.enabled).toBe(true);
  expect(resolved.download.url).toBe(DEFAULT_RERANKER_DOWNLOAD_URL);
});

test("resolveRerankerConfig accepts explicit disable, timeoutMs, and modelPath", () => {
  const modelPath =
    process.platform === "win32" ? "C:\\models\\rerank.gguf" : "/models/rerank.gguf";
  const resolved = resolveRerankerConfig({
    enabled: false,
    threads: 8,
    timeoutMs: 12_000,
    modelPath,
    download: { enabled: false },
  });
  expect(resolved.enabled).toBe(false);
  expect(resolved.threads).toBe(8);
  expect(resolved.timeoutMs).toBe(12_000);
  expect(resolved.modelPath).toBe(modelPath);
  expect(resolved.download.enabled).toBe(false);
});

test("resolveRerankerConfig rejects out-of-range timeoutMs and unknown keys", () => {
  expect(() => resolveRerankerConfig({ timeoutMs: 50 })).toThrow();
  expect(() => resolveRerankerConfig({ timeoutMs: 120_000 })).toThrow();
  expect(() => resolveRerankerConfig({ unknownField: true })).toThrow();
});
