import { join, resolve } from "node:path";
import { parseNativeArtifactManifest, type NativeArtifactManifest } from "./manifest";
import darwinArm64Manifest from "./darwin-arm64.json";
import linuxX64Manifest from "./linux-x64.json";
import win32X64Manifest from "./win32-x64.json";

declare const LORELUM_RELEASE_NATIVE_MANIFEST: string | undefined;

interface ReleaseManifestInjection {
  readonly artifactId: string;
  readonly manifest: unknown;
}

const backendPackageRoot = resolve(import.meta.dir, "../../../..");
const developmentEmbeddingArtifactRoot = join(
  backendPackageRoot,
  ".artifacts",
  "native",
  "embedding",
);

function parseInjectedReleaseManifest(): ReleaseManifestInjection | undefined {
  const serialized =
    typeof LORELUM_RELEASE_NATIVE_MANIFEST === "string"
      ? LORELUM_RELEASE_NATIVE_MANIFEST
      : undefined;
  if (serialized === undefined) return undefined;
  try {
    const candidate: unknown = JSON.parse(serialized);
    if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
      return undefined;
    }
    return candidate as ReleaseManifestInjection;
  } catch {
    return undefined;
  }
}

interface ArtifactEntry {
  readonly id: "darwin-arm64" | "linux-x64" | "win32-x64";
  readonly platform: "darwin" | "linux" | "win32";
  readonly arch: "arm64" | "x64";
  readonly compileTarget: Bun.Build.CompileTarget;
  readonly rawManifest: unknown;
}

const artifactEntries: readonly ArtifactEntry[] = [
  {
    id: "darwin-arm64",
    platform: "darwin",
    arch: "arm64",
    compileTarget: "bun-darwin-arm64",
    rawManifest: darwinArm64Manifest,
  },
  {
    id: "linux-x64",
    platform: "linux",
    arch: "x64",
    compileTarget: "bun-linux-x64",
    rawManifest: linuxX64Manifest,
  },
  {
    id: "win32-x64",
    platform: "win32",
    arch: "x64",
    compileTarget: "bun-windows-x64",
    rawManifest: win32X64Manifest,
  },
];

export interface EmbeddingNativeArtifact {
  readonly id: "darwin-arm64" | "linux-x64" | "win32-x64";
  readonly platform: "darwin" | "linux" | "win32";
  readonly arch: "arm64" | "x64";
  readonly compileTarget: Bun.Build.CompileTarget;
  readonly manifest: NativeArtifactManifest;
}

const resolvedCache = new Map<string, EmbeddingNativeArtifact>();

/** Return the shipped embedding runtime for one OS and architecture, if supported. */
export function resolveEmbeddingNativeArtifact(
  platform: NodeJS.Platform,
  arch: string,
): EmbeddingNativeArtifact | undefined {
  const entry = artifactEntries.find((item) => item.platform === platform && item.arch === arch);
  if (entry === undefined) return undefined;
  let resolved = resolvedCache.get(entry.id);
  if (resolved === undefined) {
    const injected = parseInjectedReleaseManifest();
    const raw = injected?.artifactId === entry.id ? injected.manifest : entry.rawManifest;
    resolved = {
      id: entry.id,
      platform: entry.platform,
      arch: entry.arch,
      compileTarget: entry.compileTarget,
      manifest: parseNativeArtifactManifest(raw),
    };
    resolvedCache.set(entry.id, resolved);
  }
  return resolved;
}

/** Development candidates are private to the backend package, never release output. */
export function developmentEmbeddingArtifactDirectory(artifact: EmbeddingNativeArtifact): string {
  return join(developmentEmbeddingArtifactRoot, artifact.id);
}

/** Installed artifacts remain adjacent to the compiled executable's resolved release root. */
export function installedEmbeddingArtifactDirectory(
  releaseRoot: string,
  artifact: EmbeddingNativeArtifact,
): string {
  return join(releaseRoot, "native", artifact.id);
}
