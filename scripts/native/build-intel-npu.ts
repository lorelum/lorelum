import { copyFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { win32NativeToolchain } from "./win32-toolchain";
import { NATIVE_SYSTEM_DEPENDENCIES } from "../../packages/backend/src/runtime/native/embedding/manifest";

// Local enhanced staging only. The regular Windows build has no SDK or Python dependency.
export async function stageIntelNpu(directory: string, python: string) {
  const root = resolve(import.meta.dir, "../..");
  const tools = win32NativeToolchain(root);
  // A cache hit for lore-model need not have populated this worktree's compiler.
  await tools.prepare();
  const source = join(root, "native/embed/backends/intel_npu");
  const output = join(directory, "native/intel-npu");
  mkdirSync(output, { recursive: true });
  function run(command: string[], env?: Record<string, string>) {
    const result = Bun.spawnSync(command, { env: env ?? process.env, stderr: "inherit" });
    if (result.exitCode !== 0) throw new Error(`Intel NPU build failed: ${command[0]}`);
    return result.stdout.toString().trim();
  }
  const sdk = run([
    python,
    "-c",
    "import pathlib,openvino;print(pathlib.Path(openvino.__file__).parent)",
  ]);
  run([python, join(source, "graph.py"), output]);
  const libs = join(sdk, "libs");
  run(
    [
      tools.gppExecutable,
      "-std=c++20",
      "-O3",
      "-static",
      "-shared",
      "-Wl,--no-insert-timestamp",
      `-I${join(sdk, "include")}`,
      join(source, "openvino.cpp"),
      join(libs, "openvino_c.lib"),
      "-o",
      join(output, "lore-npu.dll"),
    ],
    tools.childEnvironment,
  );
  for (const name of [
    "openvino",
    "openvino_c",
    "openvino_ir_frontend",
    "openvino_intel_npu_plugin",
    "openvino_intel_npu_compiler",
    "openvino_intel_npu_compiler_loader",
    "openvino_intel_npu_vm_runtime",
    "tbb12",
  ]) {
    copyFileSync(join(libs, `${name}.dll`), join(output, `${name}.dll`));
  }
  const notices = join(sdk, "../openvino-2026.5.1.dist-info/licenses");
  for (const name of [
    "LICENSE",
    "licensing/runtime-third-party-programs.txt",
    "licensing/onetbb_third-party-programs.txt",
    "licensing/onednn_third-party-programs.txt",
  ]) {
    const file = join(notices, name);
    if (!readFileSync(file, "utf8").trim()) throw new Error(`Empty OpenVINO notice: ${name}`);
    copyFileSync(
      file,
      join(output, name === "LICENSE" ? "LICENSE.txt" : name.slice("licensing/".length)),
    );
  }
  const files = readdirSync(output)
    .filter((name) => !name.endsWith(".txt"))
    .sort();
  // The driver supplies Level Zero; OpenVINO also requires the x64 VC++ redistributable.
  const allowed = new Set([
    ...NATIVE_SYSTEM_DEPENDENCIES["win32-x64"],
    "advapi32.dll",
    "ntdll.dll",
    "ws2_32.dll",
    "ze_loader.dll",
    "msvcp140.dll",
    "vcruntime140.dll",
    "vcruntime140_1.dll",
    ...files.filter((name) => name.endsWith(".dll")).map((name) => name.toLowerCase()),
  ]);
  return files.map((name) => {
    if (name.endsWith(".dll")) {
      for (const dep of tools.dynamicDependencies(join(output, name))) {
        if (!allowed.has(dep.toLowerCase()))
          throw new Error(`Undeclared Intel NPU dependency: ${name} imports ${dep}`);
      }
    }
    const bytes = readFileSync(join(output, name));
    return {
      name,
      bytes: bytes.length,
      sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
    };
  });
}
