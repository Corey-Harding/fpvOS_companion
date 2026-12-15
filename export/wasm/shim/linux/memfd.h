/* For kestrel-gnd ui_lvgl/hud_buffer.cpp under emscripten: the renderer
   process's shared buffer, which the Companion's inline HUD never makes.
   memfd_create fails (ENOSYS), as on a kernel without it. */
#pragma once
#include <errno.h>
#define MFD_CLOEXEC 1U
#define MFD_ALLOW_SEALING 2U
#define SYS_memfd_create 0x7fff
#define syscall kestrel_web_syscall
static inline long kestrel_web_syscall(long, ...) { errno = ENOSYS; return -1; }
