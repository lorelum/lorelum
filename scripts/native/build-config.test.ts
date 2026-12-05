import { expect, test } from "bun:test";
import { resolve } from "node:path";
import buildConfig from "../../native/embedding/build-config.json";
import darwinTrusted from "../../packages/backend/src/runtime/native/embedding/darwin-arm64.json";
import linuxTrusted from "../../packages/backend/src/runtime/native/embedding/linux-x64.json";
import win32Trusted from "../../packages/backend/src/runtime/native/embedding/win32-x64.json";
import { stableSha256 } from "./cache-paths";
import { EMPTY_SHA256, resolveEmbedSourceIdentity } from "./embed-source";
import { assertNativePatchDigest } from "./source-tree";

const repositoryRoot = resolve(import.meta.dir, "../..");

type Target = "darwin-arm64" | "linux-x64" | "win32-x64";

function targetSource(target: Target) {
  const cfg = buildConfig.targets[target] as { engine?: string; version?: string };
  if (cfg.engine === "lore-embed") {
    return resolveEmbedSourceIdentity(repositoryRoot, cfg.version ?? "0.1.0");
  }
  return buildConfig.source;
}

function targetPatchSha256(target: Target): string {
  const cfg = buildConfig.targets[target] as { engine?: string };
  return cfg.engine === "lore-embed" ? EMPTY_SHA256 : buildConfig.patch.sha256;
}

function expandedCmakeFlags(target: Target): readonly string[] {
  const cfg = buildConfig.targets[target] as {
    engine?: string;
    version?: string;
    cmakeFlags: readonly string[];
  };
  const isEmbed = cfg.engine === "lore-embed";
  const src = targetSource(target);
  return cfg.cmakeFlags.map((flag) =>
    flag
      .replace("@BUILD_NUMBER@", buildConfig.source.tag.slice(1))
      .replace("@EMBED_VERSION@", cfg.version ?? "0.1.0")
      .replace(
        "@BUILD_COMMIT@",
        isEmbed
          ? src.commit.slice(0, 12)
          : `${buildConfig.source.commit.slice(0, 8)}-lorelum.${buildConfig.patch.sha256.slice(0, 8)}`,
      ),
  );
}

/** The trusted manifests and the reviewed recipe must describe the same build inputs. */
function recipeIdentity(target: Target): string {
  return stableSha256({
    schemaVersion: buildConfig.schemaVersion,
    source: targetSource(target),
    patchSha256: targetPatchSha256(target),
    cmakeFlags: expandedCmakeFlags(target),
    model: buildConfig.model,
  });
}

test("each target's recipe identity still reproduces its trusted manifest", () => {
  expect(recipeIdentity("darwin-arm64")).toBe(darwinTrusted.recipeIdentity);
  expect(recipeIdentity("linux-x64")).toBe(linuxTrusted.recipeIdentity);
  expect(recipeIdentity("win32-x64")).toBe(win32Trusted.recipeIdentity);
});

test("trusted manifests record exactly the expanded recipe flags", () => {
  expect(darwinTrusted.cmakeFlags).toEqual(expandedCmakeFlags("darwin-arm64"));
  expect(linuxTrusted.cmakeFlags).toEqual(expandedCmakeFlags("linux-x64"));
  expect(win32Trusted.cmakeFlags).toEqual(expandedCmakeFlags("win32-x64"));
});

test("x64 recipes keep the AVX2 baseline", () => {
  for (const target of ["linux-x64", "win32-x64"] as const) {
    const flags = buildConfig.targets[target].cmakeFlags;
    expect(flags).toContain("-DGGML_NATIVE=OFF");
    for (const cap of ["GGML_SSE42", "GGML_AVX", "GGML_AVX2", "GGML_BMI2", "GGML_FMA", "GGML_F16C"])
      expect(flags).toContain(`-D${cap}=ON`);
    // VNNI and AVX-512 stay off so the baseline remains Haswell-era (2013+) x86-64 CPUs.
    expect(flags.join(" ")).not.toMatch(/GGML_AVX_VNNI|GGML_AVX512/);
  }
  // The darwin-only architecture and deployment flags must not leak into Linux builds.
  for (const flag of buildConfig.targets["linux-x64"].cmakeFlags)
    expect(flag).not.toMatch(/^-DCMAKE_OSX_|^-DGGML_CPU_ARM_ARCH/);
});

test("reviewed patch file matches its pinned digest", () => {
  expect(() => assertNativePatchDigest(repositoryRoot)).not.toThrow();
});
