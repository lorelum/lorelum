import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import buildConfig from "../../native/embedding/build-config.json";
import darwinTrusted from "../../packages/backend/src/runtime/native/embedding/darwin-arm64.json";
import linuxTrusted from "../../packages/backend/src/runtime/native/embedding/linux-x64.json";
import win32Trusted from "../../packages/backend/src/runtime/native/embedding/win32-x64.json";
import { stableSha256 } from "./cache-paths";
import {
  computeKernelsCuSha256,
  findMisalignedWmmaSharedBuffers,
  isPtxIsaCompatible,
  parsePtxIsaVersion,
  readEmbeddedPtxSourceSha256,
} from "./compile-cuda-ptx";
import { EMPTY_SHA256, resolveEmbedSourceIdentity } from "./embed-source";

const repositoryRoot = resolve(import.meta.dir, "../..");

type Target = "darwin-arm64" | "linux-x64" | "win32-x64";

function targetSource(target: Target) {
  return resolveEmbedSourceIdentity(repositoryRoot, buildConfig.targets[target].version);
}

function expandedCmakeFlags(target: Target): readonly string[] {
  const cfg = buildConfig.targets[target];
  const src = targetSource(target);
  return cfg.cmakeFlags.map((flag) =>
    flag.replace("@EMBED_VERSION@", cfg.version).replace("@BUILD_COMMIT@", src.commit.slice(0, 12)),
  );
}

/** The trusted manifests and the reviewed recipe must describe the same build inputs. */
function recipeIdentity(target: Target): string {
  return stableSha256({
    schemaVersion: buildConfig.schemaVersion,
    source: targetSource(target),
    patchSha256: EMPTY_SHA256,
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

test("all targets use lore-embed and x64 recipes stay portable baseline x86-64", () => {
  for (const target of ["darwin-arm64", "linux-x64", "win32-x64"] as const) {
    expect(buildConfig.targets[target].engine).toBe("lore-embed");
  }
  for (const target of ["linux-x64", "win32-x64"] as const) {
    const joined = buildConfig.targets[target].cmakeFlags.join(" ");
    // Multi-ISA x64 SIMD flags are isolated per translation unit inside native/embed/CMakeLists.txt;
    // global flags must never force host-specific ISA instructions into baseline core/dispatch TUs.
    expect(joined).not.toMatch(/-march=native|-mavx2|-mavx512|-DCMAKE_OSX_/);
  }
});

test("embedded CUDA sm_75 PTX stays in sync with kernels.cu, within PTX 7.8, and 16B shared-aligned", () => {
  expect(readEmbeddedPtxSourceSha256()).toBe(computeKernelsCuSha256());
  const ptx = readFileSync(
    resolve(repositoryRoot, "native/embed/backends/cuda/kernels_sm75.ptx"),
    "utf8",
  );
  const version = parsePtxIsaVersion(ptx);
  expect(version).toBeDefined();
  expect(isPtxIsaCompatible(version!)).toBe(true);
  expect(findMisalignedWmmaSharedBuffers(ptx)).toEqual([]);
});
