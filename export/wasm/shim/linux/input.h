/* For kestrel-gnd ui_lvgl/input.cpp under emscripten (key events from a
   receiver's buttons, which an export never reads). */
#pragma once
#include <stdint.h>
#include <sys/time.h>
#define EV_KEY 0x01
struct input_event { struct timeval time; uint16_t type, code; int32_t value; };
