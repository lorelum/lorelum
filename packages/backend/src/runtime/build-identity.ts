import { readdir, readFile, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

declare const LORELUM_BUILD_IDENTITY: string | undefined;

const SOURCE_PACKAGES = ["backend", "cli", "config", "engine", "format", "log"] as const;

/** Source identity binds checkout + production source; compiled identity is assigned once per build. */
export async function currentBuildIdentity(entrypoint: string): Promise<string> {
  if (isCompiledEntrypoint(entrypoint)) {
    if (typeof LORELUM_BUILD_IDENTITY !== "string")
      throw new Error(
        "CLI build identity is missing; build with bun run build:cli-only or build:cli.",
      );
    return LORELUM_BUILD_IDENTITY;
  }
  const root = await realpath(resolve(dirname(entrypoint), "../../.."));
  const [packageJsons, packageDirs, lockfile, nativeFiles] = await Promise.all([
    Promise.all(
      SOURCE_PACKAGES.map((name) => readFile(join(root, "packages", name, "package.json"))),
    ),
    Promise.all(
      SOURCE_PACKAGES.map((name) => collectDirectory(join(root, "packages", name, "src"))),
    ),
    readFile(join(root, "bun.lock")),
    collectDirectory(join(root, "native", "embedding")),
  ]);
  const hash = new Bun.CryptoHasher("sha256");
  hash.update(root);
  for (let i = 0; i < SOURCE_PACKAGES.length; i++) {
    hash.update(packageJsons[i]!);
    for (const entry of packageDirs[i]!) {
      hash.update(entry.name);
      hash.update(entry.bytes);
    }
  }
  hash.update(lockfile);
  for (const entry of nativeFiles) {
    hash.update(entry.name);
    hash.update(entry.bytes);
  }
  return hash.digest("hex");
}

async function collectDirectory(
  directory: string,
): Promise<readonly { readonly name: string; readonly bytes: Uint8Array }[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const items = await Promise.all(
    entries.map(async (entry) => {
      if (entry.name.includes(".test.") || entry.name.includes(".test-helper.")) return [];
      const file = join(directory, entry.name);
      if (entry.isDirectory()) return collectDirectory(file);
      if (entry.isFile()) return [{ name: entry.name, bytes: await readFile(file) }];
      return [];
    }),
  );
  return items.flat();
}

/** Bun has used both virtual-root forms; normalize separators for Windows builds. */
export function isCompiledEntrypoint(entrypoint: string): boolean {
  const normalized = entrypoint.replaceAll("\\", "/");
  return normalized.includes("/$bunfs/") || /^[A-Za-z]:\/~BUN\//.test(normalized);
}
