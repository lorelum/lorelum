import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const repositoryRoot = resolve(import.meta.dir, "../..");
const cuPath = resolve(repositoryRoot, "native/embed/backends/cuda/kernels.cu");
const ptxPath = resolve(repositoryRoot, "native/embed/backends/cuda/kernels_sm75.ptx");

export const CUDA_PTX_HEADER_PREFIX = "// lore-embed-kernels-sha256: ";
export const MAX_SUPPORTED_PTX_ISA = { major: 7, minor: 8 } as const;

export function parsePtxIsaVersion(ptxText: string): { major: number; minor: number } | undefined {
  const match = /^\s*\.version\s+(\d+)\.(\d+)\s*$/m.exec(normalizeLineEndings(ptxText));
  if (!match) return undefined;
  return { major: Number(match[1]), minor: Number(match[2]) };
}

export function isPtxIsaCompatible(version: { major: number; minor: number }): boolean {
  return (
    version.major < MAX_SUPPORTED_PTX_ISA.major ||
    (version.major === MAX_SUPPORTED_PTX_ISA.major && version.minor <= MAX_SUPPORTED_PTX_ISA.minor)
  );
}

export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

export function computeKernelsCuSha256(path = cuPath): string {
  const source = normalizeLineEndings(readFileSync(path, "utf8"));
  return createHash("sha256").update(source, "utf8").digest("hex");
}

export function readEmbeddedPtxSourceSha256(path = ptxPath): string | undefined {
  if (!existsSync(path)) return undefined;
  const firstLine = normalizeLineEndings(readFileSync(path, "utf8")).split("\n", 1)[0] ?? "";
  if (!firstLine.startsWith(CUDA_PTX_HEADER_PREFIX)) return undefined;
  const hash = firstLine.slice(CUDA_PTX_HEADER_PREFIX.length).trim();
  return /^[a-f0-9]{64}$/.test(hash) ? hash : undefined;
}

function toWslPath(winPath: string): string {
  const normalized = winPath.replace(/\\/g, "/");
  const match = /^([A-Za-z]):\/(.*)$/.exec(normalized);
  if (!match) return normalized;
  return `/mnt/${match[1]!.toLowerCase()}/${match[2]!}`;
}

function compileViaWslNvrtc(cuFilePath: string): { ptx: string; stats: string } {
  const wslCuPath = process.platform === "win32" ? toWslPath(cuFilePath) : cuFilePath;
  const pythonScript = `
import ctypes, glob, os, subprocess, sys, tempfile

venv_root = os.environ.get("LORE_CUDA_NVRTC_VENV") or os.path.expanduser("~/.local/share/lorelum-nvcc-11.8/venv")
site_pkgs = glob.glob(os.path.join(venv_root, "lib", "python*", "site-packages"))
if not site_pkgs:
    sys.stderr.write(f"CUDA NVRTC venv not found at {venv_root}\\n")
    sys.exit(2)
sp = site_pkgs[0]
nvrtc_lib_dir = os.path.join(sp, "nvidia", "cuda_nvrtc", "lib")
inc_runtime = os.path.join(sp, "nvidia", "cuda_runtime", "include")
inc_nvcc = os.path.join(sp, "nvidia", "cuda_nvcc", "include")
ptxas_bin = os.path.join(sp, "nvidia", "cuda_nvcc", "bin", "ptxas")

nvrtc_so = sorted(glob.glob(os.path.join(nvrtc_lib_dir, "libnvrtc.so*")))[0]
builtins_so = sorted(glob.glob(os.path.join(nvrtc_lib_dir, "libnvrtc-builtins.so*")))
if builtins_so:
    ctypes.CDLL(builtins_so[0], mode=ctypes.RTLD_GLOBAL)
nvrtc = ctypes.CDLL(nvrtc_so)

src = open(sys.argv[1], "rb").read().replace(b"\\r\\n", b"\\n")
prog = ctypes.c_void_p()
rc = nvrtc.nvrtcCreateProgram(ctypes.byref(prog), src, b"kernels.cu", 0, None, None)
if rc != 0:
    sys.stderr.write(f"nvrtcCreateProgram failed: {rc}\\n")
    sys.exit(1)

opts = [
    b"--gpu-architecture=compute_75",
    b"--std=c++17",
    f"-I{inc_runtime}".encode("utf-8"),
    f"-I{inc_nvcc}".encode("utf-8"),
]
c_opts = (ctypes.c_char_p * len(opts))(*opts)
rc = nvrtc.nvrtcCompileProgram(prog, len(opts), c_opts)

log_size = ctypes.c_size_t()
nvrtc.nvrtcGetProgramLogSize(prog, ctypes.byref(log_size))
if log_size.value > 1:
    log_buf = ctypes.create_string_buffer(log_size.value)
    nvrtc.nvrtcGetProgramLog(prog, log_buf)
    sys.stderr.write(log_buf.value.decode("utf-8", errors="replace"))
if rc != 0:
    sys.stderr.write(f"nvrtcCompileProgram failed: {rc}\\n")
    sys.exit(1)

ptx_size = ctypes.c_size_t()
nvrtc.nvrtcGetPTXSize(prog, ctypes.byref(ptx_size))
ptx_buf = ctypes.create_string_buffer(ptx_size.value)
nvrtc.nvrtcGetPTX(prog, ptx_buf)
nvrtc.nvrtcDestroyProgram(ctypes.byref(prog))
ptx_bytes = ptx_buf.value

if os.path.isfile(ptxas_bin):
    with tempfile.NamedTemporaryFile(suffix=".ptx", delete=False) as tf:
        tf.write(ptx_bytes)
        tmp_ptx = tf.name
    tmp_cubin = tmp_ptx + ".cubin"
    try:
        res = subprocess.run([ptxas_bin, "-arch=sm_75", "-v", tmp_ptx, "-o", tmp_cubin],
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        if res.returncode != 0:
            sys.stderr.write(res.stderr.decode("utf-8", errors="replace"))
            sys.exit(res.returncode)
        sys.stderr.write(res.stderr.decode("utf-8", errors="replace"))
    finally:
        for p in (tmp_ptx, tmp_cubin):
            if os.path.exists(p):
                os.unlink(p)

sys.stdout.buffer.write(ptx_bytes)
`;

  const command =
    process.platform === "win32"
      ? ["wsl", "python3", "-c", pythonScript, wslCuPath]
      : ["python3", "-c", pythonScript, wslCuPath];

  const proc = Bun.spawnSync(command, { stdout: "pipe", stderr: "pipe" });
  const stderr = proc.stderr.toString("utf8");
  if (proc.exitCode !== 0) {
    throw new Error(`CUDA NVRTC compilation failed (exit ${proc.exitCode}):\n${stderr}`);
  }
  return { ptx: normalizeLineEndings(proc.stdout.toString("utf8")), stats: stderr.trim() };
}

function compileViaHostNvcc(nvccPath: string, cuFilePath: string): { ptx: string; stats: string } {
  const tmpOut = `${cuFilePath}.tmp.ptx`;
  const proc = Bun.spawnSync(
    [nvccPath, "--ptx", "-arch=compute_75", "-O3", cuFilePath, "-o", tmpOut],
    {
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const stderr = proc.stderr.toString("utf8");
  if (proc.exitCode !== 0) {
    throw new Error(`nvcc compilation failed (exit ${proc.exitCode}):\n${stderr}`);
  }
  const ptx = normalizeLineEndings(readFileSync(tmpOut, "utf8"));
  Bun.spawnSync(process.platform === "win32" ? ["cmd", "/c", "del", tmpOut] : ["rm", "-f", tmpOut]);
  return { ptx, stats: stderr.trim() };
}

if (import.meta.main) {
  const args = new Set(process.argv.slice(2));
  const sha = computeKernelsCuSha256();

  if (args.has("--check")) {
    const recorded = readEmbeddedPtxSourceSha256();
    if (recorded !== sha) {
      console.error(
        `CUDA PTX out of sync with kernels.cu:\n  kernels.cu:       ${sha}\n  kernels_sm75.ptx: ${recorded ?? "<missing>"}`,
      );
      process.exit(1);
    }
    const ptxVersion = parsePtxIsaVersion(readFileSync(ptxPath, "utf8"));
    if (!ptxVersion || !isPtxIsaCompatible(ptxVersion)) {
      console.error(
        `CUDA PTX ISA version ${ptxVersion ? `${ptxVersion.major}.${ptxVersion.minor}` : "<missing>"} exceeds CUDA 11.8 ceiling (${MAX_SUPPORTED_PTX_ISA.major}.${MAX_SUPPORTED_PTX_ISA.minor})`,
      );
      process.exit(1);
    }
    console.log(
      `OK: kernels_sm75.ptx matches kernels.cu (${sha}, PTX ${ptxVersion.major}.${ptxVersion.minor})`,
    );
    process.exit(0);
  }

  const explicitNvcc = process.env.LORE_CUDA_NVCC;
  const result = explicitNvcc
    ? compileViaHostNvcc(explicitNvcc, cuPath)
    : compileViaWslNvrtc(cuPath);

  const compiledVersion = parsePtxIsaVersion(result.ptx);
  if (!compiledVersion || !isPtxIsaCompatible(compiledVersion)) {
    throw new Error(
      `Generated PTX ISA version ${compiledVersion ? `${compiledVersion.major}.${compiledVersion.minor}` : "<missing>"} exceeds CUDA 11.8 ceiling (${MAX_SUPPORTED_PTX_ISA.major}.${MAX_SUPPORTED_PTX_ISA.minor}); use CUDA 11.8 nvcc/nvrtc`,
    );
  }

  const header = [
    `${CUDA_PTX_HEADER_PREFIX}${sha}`,
    "// target: compute_75 (PTX 7.8, CUDA 11.8+ / R520+)",
    "// Generated by scripts/native/compile-cuda-ptx.ts from native/embed/backends/cuda/kernels.cu",
    "",
  ].join("\n");

  const finalPtx = `${header}${result.ptx.trimStart()}\n`;
  writeFileSync(ptxPath, finalPtx, "utf8");
  console.log(`Wrote ${ptxPath} (${Buffer.byteLength(finalPtx, "utf8")} bytes, sha256=${sha})`);
  if (result.stats.length > 0) {
    console.log(result.stats);
  }
}
