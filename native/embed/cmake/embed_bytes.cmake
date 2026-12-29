# Pure CMake script to embed a binary or text file as a C++ constexpr byte array (zero Python needed!)
file(READ "${INPUT_FILE}" HEX_CONTENT HEX)
string(LENGTH "${HEX_CONTENT}" HEX_LEN)
math(EXPR BYTE_LEN "${HEX_LEN} / 2")

string(REGEX REPLACE "([0-9a-f][0-9a-f])" "0x\\1," BYTE_LIST "${HEX_CONTENT}")
if(NULL_TERMINATE)
    set(BYTE_LIST "${BYTE_LIST}0x00")
endif()

set(EXTRA_DEFINE_LINE "")
if(DEFINED HAS_METALLIB)
    set(EXTRA_DEFINE_LINE "#define LORE_METAL_HAS_METALLIB ${HAS_METALLIB}\n")
endif()

file(WRITE "${OUTPUT_FILE}"
"#pragma once
#include <cstddef>
#include <cstdint>
${EXTRA_DEFINE_LINE}inline constexpr uint8_t ${VAR_NAME}[] = {${BYTE_LIST}};
inline constexpr size_t ${VAR_NAME}Len = ${BYTE_LEN};
")
