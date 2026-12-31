cmake_minimum_required(VERSION 3.20)
project(lore_embed LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)

option(LORE_EMBED_BUILD_TESTS "Build standalone C++ unit tests for native/embed core" ON)

set(LORE_EMBED_VERSION "0.1.0" CACHE STRING "lore-model version string")
set(LORE_EMBED_BUILD_COMMIT "dev" CACHE STRING "lore-model build identity")

find_package(Threads REQUIRED)

# Portable C++20 core (compiles on macOS, Linux, Windows without platform GPU deps)
set(CORE_SOURCES
    core/gguf.cpp
    core/tokenizer.cpp
    core/plan.cpp
    core/engine.cpp
)

set(BACKEND_SOURCES)
set(LORE_IS_X64 FALSE)
if(CMAKE_SYSTEM_PROCESSOR MATCHES "^(x86_64|AMD64|amd64)$" AND NOT APPLE)
    set(LORE_IS_X64 TRUE)
endif()

if(APPLE)
    enable_language(OBJCXX)

    set(METAL_SRC "${CMAKE_CURRENT_SOURCE_DIR}/backends/metal/kernels.metal")
    set(METAL_HDR "${CMAKE_CURRENT_BINARY_DIR}/metal_kernels_embedded.h")

    # Prefer build-time precompiled .metallib when Metal Toolchain is installed;
    # fall back to embedding the Metal shader source (compiled & OS-cached at runtime).
    execute_process(
        COMMAND xcrun -sdk macosx metal --version
        RESULT_VARIABLE METAL_TOOL_RES
        OUTPUT_QUIET ERROR_QUIET
    )
    if(METAL_TOOL_RES EQUAL 0)
        set(METAL_AIR "${CMAKE_CURRENT_BINARY_DIR}/kernels.air")
        set(METAL_LIB "${CMAKE_CURRENT_BINARY_DIR}/kernels.metallib")
        add_custom_command(
            OUTPUT "${METAL_AIR}"
            COMMAND xcrun -sdk macosx metal -O3 -std=metal3.0 -mmacosx-version-min=13.3 -c "${METAL_SRC}" -o "${METAL_AIR}"
            DEPENDS "${METAL_SRC}"
            COMMENT "Compiling Metal shaders (kernels.metal -> kernels.air)"
        )
        add_custom_command(
            OUTPUT "${METAL_LIB}"
            COMMAND xcrun -sdk macosx metallib "${METAL_AIR}" -o "${METAL_LIB}"
            DEPENDS "${METAL_AIR}"
            COMMENT "Linking Metal library (kernels.air -> kernels.metallib)"
        )
        add_custom_command(
            OUTPUT "${METAL_HDR}"
            COMMAND ${CMAKE_COMMAND}
                -DINPUT_FILE=${METAL_LIB}
                -DOUTPUT_FILE=${METAL_HDR}
                -DHAS_METALLIB=1
                -DVAR_NAME=kMetalKernelsMetallib
                -DNULL_TERMINATE=0
                -P "${CMAKE_CURRENT_SOURCE_DIR}/cmake/embed_bytes.cmake"
            DEPENDS "${METAL_LIB}" "${CMAKE_CURRENT_SOURCE_DIR}/cmake/embed_bytes.cmake"
            COMMENT "Embedding precompiled Metal library"
        )
    else()
        add_custom_command(
            OUTPUT "${METAL_HDR}"
            COMMAND ${CMAKE_COMMAND}
                -DINPUT_FILE=${METAL_SRC}
                -DOUTPUT_FILE=${METAL_HDR}
                -DHAS_METALLIB=0
                -DVAR_NAME=kMetalKernelsSource
                -DNULL_TERMINATE=1
                -P "${CMAKE_CURRENT_SOURCE_DIR}/cmake/embed_bytes.cmake"
            DEPENDS "${METAL_SRC}" "${CMAKE_CURRENT_SOURCE_DIR}/cmake/embed_bytes.cmake"
            COMMENT "Embedding Metal shader source (compiled & OS-cached at runtime)"
        )
    endif()

    list(APPEND BACKEND_SOURCES
        backends/cpu/accelerate_backend.cpp
        backends/metal/metal_backend.mm
        "${METAL_HDR}"
    )
elseif(LORE_IS_X64)
    set(CUDA_PTX_SRC "${CMAKE_CURRENT_SOURCE_DIR}/backends/cuda/kernels_sm75.ptx")
    set(CUDA_PTX_HDR "${CMAKE_CURRENT_BINARY_DIR}/cuda_kernels_embedded.h")
    add_custom_command(
        OUTPUT "${CUDA_PTX_HDR}"
        COMMAND ${CMAKE_COMMAND}
            -DINPUT_FILE=${CUDA_PTX_SRC}
            -DOUTPUT_FILE=${CUDA_PTX_HDR}
            -DVAR_NAME=kCudaKernelsPtx
            -DNULL_TERMINATE=1
            -P "${CMAKE_CURRENT_SOURCE_DIR}/cmake/embed_bytes.cmake"
        DEPENDS "${CUDA_PTX_SRC}" "${CMAKE_CURRENT_SOURCE_DIR}/cmake/embed_bytes.cmake"
        COMMENT "Embedding precompiled sm_75 CUDA PTX kernels"
    )

    # Multi-ISA x86-64 CPU backend: core & dispatch stay baseline x86-64 (SSE2 only);
    # each SIMD tier is isolated in its own translation unit to prevent SIGILL on older CPUs.
    list(APPEND BACKEND_SOURCES
        backends/cpu_x64/dispatch.cpp
        backends/cpu_x64/kernels_scalar.cpp
        backends/cpu_x64/kernels_sse42.cpp
        backends/cpu_x64/kernels_avx2.cpp
        backends/cpu_x64/kernels_avx2_vnni.cpp
        backends/cpu_x64/kernels_avx512.cpp
        backends/cpu_x64/kernels_avx512_vnni.cpp
        backends/cpu_x64/x64_backend.cpp
        backends/cuda/cuda_backend.cpp
        "${CUDA_PTX_HDR}"
    )
    if(NOT MSVC)
        set_source_files_properties(
            backends/cpu_x64/kernels_sse42.cpp
            PROPERTIES COMPILE_OPTIONS "-msse4.2"
        )
        set_source_files_properties(
            backends/cpu_x64/kernels_avx2.cpp
            PROPERTIES COMPILE_OPTIONS "-mavx2;-mfma;-mf16c"
        )
        set_source_files_properties(
            backends/cpu_x64/kernels_avx2_vnni.cpp
            PROPERTIES COMPILE_OPTIONS "-mavx2;-mfma;-mf16c;-mavxvnni"
        )
        set_source_files_properties(
            backends/cpu_x64/kernels_avx512.cpp
            PROPERTIES COMPILE_OPTIONS "-mavx512f;-mavx512dq;-mavx512bw;-mavx512vl;-mfma;-mf16c;-Wno-maybe-uninitialized"
        )
        set_source_files_properties(
            backends/cpu_x64/kernels_avx512_vnni.cpp
            PROPERTIES COMPILE_OPTIONS "-mavx512f;-mavx512dq;-mavx512bw;-mavx512vl;-mavx512vnni;-mfma;-mf16c;-Wno-maybe-uninitialized"
        )
    endif()
endif()

add_library(lore_embed STATIC ${CORE_SOURCES} ${BACKEND_SOURCES})
target_include_directories(lore_embed PUBLIC
    "${CMAKE_CURRENT_SOURCE_DIR}/include"
    "${CMAKE_CURRENT_BINARY_DIR}"
)
target_link_libraries(lore_embed PUBLIC Threads::Threads)

if(APPLE)
    # Compatible across M1/M2/M3/M4 (Apple Silicon ARMv8.4 + dotprod + fp16 + fp16fml)
    target_compile_options(lore_embed PRIVATE
        -O3
        -Wall
        -Wextra
        -march=armv8.4-a+dotprod+fp16+fp16fml
        -fobjc-arc
    )
    find_library(ACCELERATE_FRAMEWORK Accelerate REQUIRED)
    find_library(METAL_FRAMEWORK Metal REQUIRED)
    find_library(MPS_FRAMEWORK MetalPerformanceShaders REQUIRED)
    find_library(FOUNDATION_FRAMEWORK Foundation REQUIRED)
    target_link_libraries(lore_embed PUBLIC
        ${ACCELERATE_FRAMEWORK}
        ${METAL_FRAMEWORK}
        ${MPS_FRAMEWORK}
        ${FOUNDATION_FRAMEWORK}
    )
elseif(LORE_IS_X64 AND NOT MSVC)
    target_compile_options(lore_embed PRIVATE -O3 -Wall -Wextra -march=x86-64)
    if(UNIX AND NOT APPLE)
        target_link_libraries(lore_embed PUBLIC ${CMAKE_DL_LIBS})
    endif()
elseif(NOT MSVC)
    target_compile_options(lore_embed PRIVATE -O3 -Wall -Wextra)
endif()

add_executable(lore-model cli/main.cpp)
target_link_libraries(lore-model PRIVATE lore_embed)
if(WIN32)
    target_link_libraries(lore-model PRIVATE shell32)
endif()
target_compile_definitions(lore-model PRIVATE
    LORE_EMBED_VERSION="${LORE_EMBED_VERSION}"
    LORE_EMBED_BUILD_COMMIT="${LORE_EMBED_BUILD_COMMIT}"
)
if(APPLE)
    target_compile_options(lore-model PRIVATE -O3 -Wall -Wextra -march=armv8.4-a+dotprod+fp16)
elseif(LORE_IS_X64 AND NOT MSVC)
    target_compile_options(lore-model PRIVATE -O3 -Wall -Wextra -march=x86-64)
elseif(NOT MSVC)
    target_compile_options(lore-model PRIVATE -O3 -Wall -Wextra)
endif()

if(LORE_EMBED_BUILD_TESTS)
    enable_testing()
    add_executable(lore_embed_tests tests/core_test.cpp)
    target_link_libraries(lore_embed_tests PRIVATE lore_embed)
    if(NOT MSVC)
        target_compile_options(lore_embed_tests PRIVATE -O2 -Wall -Wextra)
    endif()
    add_test(NAME lore_embed_core COMMAND lore_embed_tests)
    set_tests_properties(lore_embed_core PROPERTIES TIMEOUT 30)
endif()
