// hud_export.cpp built natively, driven by the receiver's own TelemetryReader:
// the overlay at a time, for comparison with the WebAssembly build's
// (test: export/wasm/parity.sh). Same inputs, same code: the same pixels.
#include "dvr/telemetry_track.hpp"
#include <cstdio>
#include <cstdlib>
#include <string>
extern "C" {
int kx_open(int, int, const char*, const char*, int);
void kx_sample(int, double, const uint8_t*, int, const uint16_t*, int, double, double, double, int, const char*);
void kx_no_sample();
int kx_frame(double);
uint8_t* kx_pixels();
const char* kx_error();
}
int main(int argc, char** argv) {
    if (argc != 6) { std::fprintf(stderr, "usage: parity ASSETS_PROFILE VIDEO.mp4 UNTIL_US STEP_US OUT.rgba\n"); return 2; }
    if (kx_open(1920, 1080, argv[1], "-", 0)) { std::fprintf(stderr, "%s\n", kx_error()); return 1; }
    dvr::TelemetryReader reader(argv[2]);
    const uint64_t until = std::strtoull(argv[3], nullptr, 10), step = std::strtoull(argv[4], nullptr, 10);
    const void* last = nullptr; int id = 0;
    for (uint64_t us = 0; us <= until; us += step) {
        auto t = reader.at(us);
        if (!t) kx_no_sample();
        else {
            if (t.get() != last) { last = t.get(); ++id; }
            auto get = [&](const char* k) { auto i = t->sample.values.find(k); return i == t->sample.values.end() ? 0. : i->second; };
            auto c = t->sample.text.find("clock");
            kx_sample(id, double(t->us), t->sample.hud.data(), int(t->sample.hud.size()), t->sample.grid.data(),
                      get("osd.fresh") != 0, get("motion.dx"), get("motion.dy"), get("motion.bank_rad"),
                      int(get("link.warning")), c == t->sample.text.end() ? nullptr : c->second.c_str());
        }
        if (kx_frame(double(us)) < 0) { std::fprintf(stderr, "%s\n", kx_error()); return 1; }
    }
    FILE* f = std::fopen(argv[5], "wb");
    std::fwrite(kx_pixels(), 1, 1920 * 1080 * 4, f);
    std::fclose(f);
}
