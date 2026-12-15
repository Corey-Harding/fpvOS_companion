# The receiver's LVGL HUD (kestrel-gnd ui/, ui_lvgl/) as one WebAssembly
# module for the Companion's Export. Built by build.sh, under emscripten.
cmake_minimum_required(VERSION 3.13)
project(companion-hud CXX C)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(KESTREL_GND_DIR "" CACHE PATH "kestrel-gnd source tree")
set(KESTREL_LVGL_SOURCE_DIR "" CACHE PATH "LVGL source, the commit kestrel-gnd pins")
if(NOT EXISTS "${KESTREL_GND_DIR}/ui_lvgl/hud_view.cpp")
    message(FATAL_ERROR "KESTREL_GND_DIR must name a kestrel-gnd checkout")
endif()
# Headers the receiver's code includes and a browser has no use for
# (framebuffer, memfd): declared only, never reached by an export.
include_directories(BEFORE SYSTEM "${CMAKE_CURRENT_SOURCE_DIR}/shim")
# kestrel-gnd's own build of the LVGL tools, as in its KESTREL_LVGL_TOOLS_ONLY
# build: the UI model, then ui_lvgl (only the libraries this links are built).
set(PROJECT_SOURCE_DIR "${KESTREL_GND_DIR}")
include("${KESTREL_GND_DIR}/ui/sources.cmake")
kestrel_ui_library()
add_subdirectory("${KESTREL_GND_DIR}/ui_lvgl" ui_lvgl EXCLUDE_FROM_ALL)
add_executable(kestrel-hud-web "${CMAKE_CURRENT_SOURCE_DIR}/hud_export.cpp")
target_link_libraries(kestrel-hud-web PRIVATE kg_lvgl_view)
target_link_options(kestrel-hud-web PRIVATE
    -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createHudModule
    -sENVIRONMENT=web,worker,node -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=128MB
    -sFILESYSTEM=1 -sFORCE_FILESYSTEM=1 -sSTACK_SIZE=1MB
    -sEXPORTED_RUNTIME_METHODS=FS,ccall,cwrap,HEAPU8,HEAPU16,UTF8ToString,stringToNewUTF8
    -sEXPORTED_FUNCTIONS=_malloc,_free -sDISABLE_EXCEPTION_CATCHING=0)
target_compile_options(kestrel-hud-web PRIVATE -fexceptions)
