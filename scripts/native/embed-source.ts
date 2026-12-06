import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

export const EMPTY_SHA256 = createHash("sha256").update("").digest("hex");

export function nativeBuildWorktreeDirectory(repositoryRoot: string): string {
  return join(repositoryRoot, ".cache", "native-build");
}

function collectFiles(root: string, current: string, out: string[]): void {
  const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (entry.name === ".DS_Store" || entry.name === "build") continue;
    const full = join(current, entry.name);
    if (entry.isDirectory()) collectFiles(root, full, out);
    else if (entry.isFile()) out.push(full);
  }
}

/** Deterministic identity of the checked-in `native/embed/` C++/Metal source tree. */
export function resolveEmbedSourceIdentity(repositoryRoot: string, version: string) {
  const embedRoot = join(repositoryRoot, "native", "embed");
  const files: string[] = [];
  collectFiles(embedRoot, embedRoot, files);
  const hash = createHash("sha256");
  for (const file of files) {
    const rel = relative(embedRoot, file).split("\\").join("/");
    hash.update(rel);
    hash.update("\0");
    hash.update(readFileSync(file));
    hash.update("\0");
  }
  const archiveSha256 = hash.digest("hex");
  return {
    tag: `lore-embed-${version}`,
    commit: archiveSha256.slice(0, 40),
    archiveSha256,
  } as const;
}
