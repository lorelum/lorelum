/* eslint-disable no-await-in-loop -- Native acceptance scenarios run serially to avoid CPU and deadline contention. */
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import buildConfig from "../../native/embedding/build-config.json";
import { DEFAULT_MODEL_DOWNLOAD_URL } from "../../packages/backend/src/config/embedding";
import { ensurePinnedDownload } from "./download";

const root = resolve(import.meta.dir, "../..");
const platform = process.platform;
if (process.arch !== "x64" || (platform !== "linux" && platform !== "win32")) {
  throw new Error("x64 native acceptance requires Linux or Windows x64");
}
const target = `${platform}-x64`;
const staged = join(root, "dist", "release", target);
const model = join(
  root,
  ".cache",
  "embedding-validation",
  "模型 fixtures",
  buildConfig.model.fileName,
);
await mkdir(dirname(model), { recursive: true });
await ensurePinnedDownload(
  {
    ...buildConfig.model,
    url: DEFAULT_MODEL_DOWNLOAD_URL,
    destination: model,
  },
  AbortSignal.timeout(120_000),
);

const suffix = platform === "win32" ? ".exe" : "";
const cli = join(staged, `lore${suffix}`);
const executable = join(staged, "native", target, `lore-model${suffix}`);
const env = { ...process.env };
delete env.LORE_EMBED_CPU_LEVEL;
delete env.LORE_EMBED_DEVICE;
async function run(args: readonly string[], environment = env): Promise<void> {
  console.log(`> ${args.map((arg) => JSON.stringify(arg)).join(" ")}`);
  const child = Bun.spawn([...args], {
    cwd: root,
    env: environment,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });
  const code = await child.exited;
  if (code !== 0) throw new Error(`Acceptance command failed (${code}): ${args[1] ?? args[0]}`);
}

const bun = process.execPath;
const inference = [
  bun,
  "packages/backend/integration/native-inference.integration.ts",
  model,
  executable,
];
await run(inference);
await run(inference, { ...env, LORE_EMBED_CPU_LEVEL: "sse42" });
for (const mode of ["startup", "encoding", "direct-version"]) {
  await run([
    bun,
    "scripts/native/test-parent-liveness.ts",
    "--mode",
    mode,
    "--model",
    model,
    "--executable",
    executable,
  ]);
}
await run([bun, "packages/backend/integration/embedding.integration.ts", model]);
await run([bun, "packages/backend/integration/daemon-embedding.integration.ts", model, cli]);
await run([bun, "packages/cli/integration/project-context-native-smoke.integration.ts", model]);
