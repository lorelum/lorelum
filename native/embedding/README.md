# Embedding native runtime

This directory configures the build recipes used to produce Lorelum's first-party `lore-model` (`native/embed` / `lore-embed`) native embedding runtime under the ignored `packages/backend/.artifacts/native/embedding/<target>/` directory (`dist/` is reserved for release staging and archives):

- `darwin-arm64` builds `native/embed` with Apple Metal GPU acceleration (plus Metal+Accelerate heterogeneous batching and an L2-resident Q4_0 CPU fast path for short queries) over a framed binary `stdin/stdout` pipe (`lore-model --stdio`). It links only macOS system libraries and frameworks (`Metal`, `MetalPerformanceShaders`, `Accelerate`, `Foundation`, `CoreFoundation`, `libobjc`, `libc++`, `libSystem`).
- `linux-x64` and `win32-x64` build `native/embed` with a single-binary pure-CPU x86-64 multi-ISA runtime dispatcher (`CPUID + XGETBV`): `AVX-512 VNNI -> AVX-512 -> AVX-VNNI -> AVX2 -> SSE4.2 -> Scalar`, over the same framed binary `stdin/stdout` pipe (`lore-model --stdio`). Core, dispatch, and CLI translation units compile at baseline x86-64 (SSE2 only) while each SIMD kernel tier lives in an isolated translation unit so older CPUs never hit `SIGILL`. `LORE_EMBED_CPU_LEVEL=scalar|sse42|avx2|avx2_vnni|avx512|avx512_vnni` overrides the selected tier (always capped to host-supported ISAs).

On all three platforms, a dedicated `stdin` reader thread in `--stdio` mode exits immediately with `_Exit(0)` when the daemon closes `stdin` or dies (including mid-batch); direct invocations such as `lore-model --version` do not enter `--stdio` mode and are unaffected by closed `stdin`.

Build and validate the host's native artifact (macOS arm64, Linux x64, Windows x64):

```sh
bun run build:native
bun scripts/native/test-parent-liveness.ts --mode startup
bun scripts/native/test-parent-liveness.ts --mode encoding
bun scripts/native/test-parent-liveness.ts --mode direct-version
```

The `direct-version` mode verifies that direct CLI invocation prints the `lore-model` version banner even when `stdin` is closed.

### Optional Windows x64 Intel NPU staging

For a local accelerated build, set `LORE_BUILD_OPENVINO_PYTHON` to the absolute path of a build-only Python interpreter with `openvino==2026.5.1` and NumPy installed, then run `bun run build:cli`. Leave it unset for the standard CPU package. Use the complete staged directory, including the sibling `native/intel-npu` directory. The CLI embeds its file digests; Python is not required at runtime. Inspect the staged OpenVINO license and notices before redistribution.

The optional DLL uses the OpenVINO C API. Its three static graph templates contain no model weights; the verified GGUF supplies them at preparation. The Intel driver must provide Level Zero and the host must have the Microsoft Visual C++ x64 runtime. Missing dependencies disable acceleration, not CPU indexing. Build staging checks imports and notices; the Backend verifies executable components and templates only before preparing the NPU.

For comparison run the same isolated Pack build with `LORE_EMBED_DEVICE=cpu` in a fresh Backend. Measure first preparation and switching profiles separately from warm incremental indexing. After restart or idle release, complete hybrid indexes remain readable. New work uses CPU until this process confirms acceleration; an old disk cache alone cannot select hybrid encoding.

Linux builds use the distribution's `cmake` and `c++` (no pinned CMake download); the cache key fingerprints the system CMake, compiler, and glibc versions in place of the macOS SDK. The binary links only the system runtime (`libc.so.6`, `libstdc++.so.6`, `libm.so.6`, `libgcc_s.so.1`) and stays portable across distributions with a compatible glibc.

Windows builds download the pinned CMake win64 zip and WinLibs MinGW-w64 GCC (UCRT, x86_64-posix-seh) into this worktree's `.cache/native-build/tools/`; no system install or PATH change is required. Extraction runs through `System32\tar.exe` (bsdtar). The recipe links `-static` so `lore-model.exe` depends only on Windows system DLLs and sets `--no-insert-timestamp` so link time does not change the executable digest. The cache key fingerprints the pinned toolchain digests plus the Windows build number.

`build:native` keeps downloaded toolchains and CMake intermediates in this worktree's ignored `.cache/native-build/`. Its completed runtime is shared through the operating system cache: on macOS, `~/Library/Caches/Lorelum/native/v1`; on Linux, `$XDG_CACHE_HOME/lorelum/native/v1` or `~/.cache/lorelum/native/v1`; on Windows, `%LOCALAPPDATA%\Lorelum\Cache\native\v1`. The first matching build creates a verified cache entry. A later worktree with the same recipe and compiler/SDK fingerprint copies that entry into its own `.artifacts` candidate without rebuilding. Delete the system cache root to force a rebuild.

The checked-in target manifests in `packages/backend/src/runtime/native/embedding/` record the reviewed source recipes and build evidence. Source preparation accepts a locally built candidate only when its target, recipe fields, model identity, and executable validate. Release staging embeds the actual staged manifest in its CLI; the compiled release requires an exact match with the adjacent manifest. Full build/package validation also checks the complete file set, licenses/notices, and dynamic dependencies. A build never silently updates the checked-in trust anchor.

Each preparation verifies the matching native manifest/executable before downloading a model, then checks the selected model's size and full digest once. `PreparedEmbeddingResources` hands the resulting paths and native build identity directly to the process lifetime. A downloaded partial is verified before atomic promotion, without rehashing the published path. Ready encoding does not stat or hash model/native/license files before or after use; readiness and owned-process lifecycle checks remain active. A new preparation verifies again, without a process-wide verification cache or persistent marker. Readable model symlinks/hardlinks are supported; private partial-file writing and credential protections remain separate.

Changing the recipe (`native/embed/` sources, model, or CMake flags) updates trust anchors in two phases:

1. **Before building**, update the recipe inputs in `native/embedding/build-config.json` (or `native/embed/` sources), then update the recipe-identity fields of every target manifest: `source`, `patchSha256`, `recipeIdentity`, and `cmakeFlags`. `recipeIdentity` is the `stableSha256` of `{schemaVersion, source, patchSha256, cmakeFlags, model}`. `bun run build:native` validates each freshly built candidate against these fields and fails with "native artifact manifest differs from the current source recipe" when the anchor lags behind, so the anchor must lead the build.
2. **After building and validating the candidate** (parent-liveness modes, backend checks), copy the freshly written `packages/backend/.artifacts/native/embedding/<target>/manifest.json` over the built platform's checked-in manifest to record its real `files` hashes and `buildIdentity`. Platforms you did not build keep their last verified file hashes until their own rebuild refreshes them; their phase-1 identity fields already match the new recipe, so source development on those platforms keeps validating.

The x64 Native Embed jobs build the complete staging directory and run `bun scripts/native/accept-x64.ts` with the pinned GGUF. The script checks real inference on the staged sidecar in automatic and SSE4.2-capped modes, parent exit, Backend lifecycle, and CLI semantic smoke. On success the job uploads the tested sidecar, manifest, and notice together. This smoke is not a frozen-corpus quality or end-to-end throughput benchmark.

Run the backend acceptance separately after the native build:

```sh
bun packages/backend/integration/native-inference.integration.ts /absolute/path/to/granite-q4_0.gguf
bun packages/backend/integration/embedding.integration.ts /absolute/path/to/granite-q4_0.gguf
bun packages/backend/integration/daemon-embedding.integration.ts /absolute/path/to/granite-q4_0.gguf
bun packages/backend/integration/idle-memory.integration.ts /absolute/path/to/granite-q4_0.gguf
```

The direct native inference script bypasses Backend and local configuration, explicitly using 2, 4, and 8 threads with the production `--stdio` launch arguments. Each process serves 20 requests covering English/Chinese singleton and short/long batch inputs, with 384-dimensional finite, normalized vectors. It accepts an optional second argument naming an unpacked release's native executable, so archive verification can exercise the shipped bytes instead of only checking version, describe, and process startup. A real model must be supplied; it performs no download.

The HTTP embedding script optionally accepts a second argument pointing to the preserved validation reference directory; this also checks frozen tokenizer and Q4 vectors. It performs no model download. The daemon script uses an isolated runtime directory and verifies process reuse, timeout/crash recovery, parent death, and clean daemon restart.

The idle-memory script exercises the real production default of 60 seconds without native work, taking about two idle cycles (roughly two minutes of waiting, plus loading and inference). Using isolated Backend/native resources and a read-only model, it checks long-input high-water reclamation, same-shaped batch vectors before and after wake, native process reuse, ready status and repeated ready load without waking or pinning the model, and explicit unload/reload. It samples macOS physical footprint and RSS, requires a substantial relative idle-memory reduction (at least 50%), and reports cold-load, encoding, and wake latency as local observations, not cross-platform memory or latency guarantees. Wake remains inside the existing embedding request deadline. This only reduces idle retention, not inference peak memory; the Backend and native service remain running during idle reclamation.

For the integration entrypoints, scenario boundaries, optional frozen references, and the distinction between acceptance and performance observations, see the [backend integration guide](../../docs/development/backend-integration.md).
