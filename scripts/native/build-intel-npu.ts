import { copyFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { win32NativeToolchain } from "./win32-toolchain";
import { NATIVE_SYSTEM_DEPENDENCIES } from "../../packages/backend/src/runtime/native/embedding/manifest";

// Local enhanced staging only. Standard builds never need the SDK or Python.
export async function stageIntelNpu(directory: string, python: string) {
  const root = resolve(import.meta.dir, "../..");
  const tools = process.platform === "win32" ? win32NativeToolchain(root) : undefined;
  await tools?.prepare();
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
      tools?.gppExecutable ?? "g++",
      "-std=c++20",
      "-O3",
      "-shared",
      ...(tools
        ? ["-static", "-Wl,--no-insert-timestamp"]
        : ["-fPIC", "-fvisibility=hidden", "-Wl,-z,defs,-rpath,$ORIGIN"]),
      `-I${join(sdk, "include")}`,
      join(source, "openvino.cpp"),
      join(libs, tools ? "openvino_c.lib" : "libopenvino_c.so.2651"),
      "-o",
      join(output, tools ? "lore-npu.dll" : "liblore-npu.so"),
    ],
    tools?.childEnvironment,
  );
  const libraries = tools
    ? [
        "openvino",
        "openvino_c",
        "openvino_ir_frontend",
        "openvino_intel_npu_plugin",
        "openvino_intel_npu_compiler",
        "openvino_intel_npu_compiler_loader",
        "openvino_intel_npu_vm_runtime",
        "tbb12",
      ].map((name) => `${name}.dll`)
    : [
        "libopenvino.so.2651",
        "libopenvino_c.so.2651",
        "libopenvino_ir_frontend.so.2651",
        "libopenvino_intel_npu_plugin.so",
        "libtbb.so.12",
      ];
  for (const name of libraries) copyFileSync(join(libs, name), join(output, name));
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
    ...libraries,
    ...NATIVE_SYSTEM_DEPENDENCIES[tools ? "win32-x64" : "linux-x64"],
    ...(tools
      ? [
          "advapi32.dll",
          "ntdll.dll",
          "ws2_32.dll",
          "ze_loader.dll",
          "msvcp140.dll",
          "vcruntime140.dll",
          "vcruntime140_1.dll",
        ]
      : ["libdl.so.2", "libpthread.so.0", "ld-linux-x86-64.so.2"]),
  ]);
  return files.map((name) => {
    if (/\.(dll|so)(\.|$)/.test(name)) {
      const path = join(output, name);
      const deps = tools
        ? tools.dynamicDependencies(path).map((dep) => dep.toLowerCase())
        : Array.from(
            run(["readelf", "-d", path]).matchAll(/\(NEEDED\).*?\[([^\]]+)\]/g),
            (match) => match[1]!,
          );
      for (const dep of deps) {
        if (!allowed.has(dep))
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
