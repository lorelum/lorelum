import { lstat, readdir, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { EMBEDDING_MODEL } from "../../modules/embedding/model";
import { sha256File } from "./embedding/manifest";

declare const LORELUM_INTEL_NPU: string | undefined;
type FileRecord = { name: string; bytes: number; sha256: string };
const manifest: FileRecord[] | undefined =
  process.platform === "win32" &&
  process.arch === "x64" &&
  process.env.LORE_EMBED_DEVICE !== "cpu" &&
  typeof LORELUM_INTEL_NPU === "string"
    ? JSON.parse(LORELUM_INTEL_NPU)
    : undefined;
export const intelNpuInstalled = manifest !== undefined;

// The standard sidecar's path was already resolved against the real CLI installation.
export function npuPaths(executable: string) {
  if (!manifest) return undefined;
  const recipe = new Bun.CryptoHasher("sha256").update(JSON.stringify(manifest)).digest("hex");
  return {
    directory: join(dirname(executable), "..", "intel-npu"),
    cache: join(
      homedir(),
      ".lorelum",
      "cache",
      "native",
      "intel-npu",
      EMBEDDING_MODEL.sha256,
      recipe,
    ),
  };
}

export async function verifyNpuComponents(directory: string, cache: string, signal: AbortSignal) {
  if (!manifest) throw new Error("Intel NPU component not installed");
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Invalid Intel NPU directory");
  const entries = (await readdir(directory, { withFileTypes: true })).filter(
    (entry) => !entry.isFile() || !entry.name.endsWith(".txt"),
  );
  if (entries.length !== manifest.length) throw new Error("Unexpected Intel NPU component layout");
  for (const file of manifest) {
    signal.throwIfAborted();
    const entry = entries.find((e) => e.name === file.name);
    if (!entry?.isFile() || entry.isSymbolicLink())
      throw new Error(`Invalid Intel NPU component: ${file.name}`);
    const source = join(directory, file.name);
    // eslint-disable-next-line no-await-in-loop -- bound peak memory to one runtime DLL.
    if (Bun.file(source).size !== file.bytes || (await sha256File(source)) !== file.sha256)
      throw new Error(`Intel NPU component mismatch: ${file.name}`);
  }
  signal.throwIfAborted();
  await mkdir(cache, { recursive: true });
}
