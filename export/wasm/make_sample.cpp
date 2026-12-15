// A sample DVR recording for the Companion's Export tests, made as an AR9311
// receiver makes one (kestrel-gnd dvr/stream_recorder.cpp): the pictures
// muxed by the receiver's minimp4 as CameraTrack does (plain, every picture
// its own duration, 90 kHz), and beside them the telemetry sidecar written by
// the receiver's TelemetryWriter, each picture's sample at its start, its
// hud_v1 the receiver's Controller::hud_data() encoded by hud_ipc::encode -
// app/recorded_hud.hpp's record_hud(), on a simulated flight.
//
//   make_sample IN.h265|IN.h264 OUT.mp4 FPS hevc|avc WIDTH HEIGHT
// IN: an Annex-B stream with no reordering (ffmpeg -bf 0).
#include "dvr/telemetry_track.hpp"
#include "ui/controller.hpp"
#include "ui_lvgl/hud_protocol.hpp"
#include "third_party/minimp4.h"
#include <cmath>
#include <cstdio>
#include <cstring>
#include <ctime>
#include <fstream>
#include <iterator>
#include <stdexcept>
#include <vector>

using namespace kestrel_ui;
namespace {
struct Nal { size_t at, size; };
std::vector<Nal> nals(const std::vector<uint8_t>& b) {
    std::vector<Nal> out;
    size_t i = 0, start = std::string::npos;
    while (i + 3 <= b.size()) {
        if (b[i] == 0 && b[i + 1] == 0 && b[i + 2] == 1) {
            size_t end = i;
            if (end > 0 && b[end - 1] == 0) --end;
            if (start != std::string::npos) out.push_back({start, end - start});
            start = i + 3; i += 3;
        } else ++i;
    }
    if (start != std::string::npos) out.push_back({start, b.size() - start});
    return out;
}
// Access units: a picture's first slice (first_slice_segment_in_pic_flag /
// first_mb_in_slice 0) or a parameter set after a slice starts the next one.
std::vector<std::vector<uint8_t>> pictures(const std::vector<uint8_t>& b, bool hevc) {
    std::vector<std::vector<uint8_t>> out;
    std::vector<uint8_t> cur;
    bool has_slice = false;
    for (const auto& n : nals(b)) {
        const uint8_t* p = b.data() + n.at;
        bool slice, first, param;
        if (hevc) {
            const int t = (p[0] >> 1) & 63;
            slice = t <= 31; first = slice && (p[2] & 0x80); param = t >= 32 && t <= 40;
        } else {
            const int t = p[0] & 31;
            slice = t >= 1 && t <= 5; first = slice && (p[1] & 0x80); param = t >= 6 && t <= 9;
        }
        if (has_slice && (first || param)) { out.push_back(std::move(cur)); cur.clear(); has_slice = false; }
        static const uint8_t sc[] = {0, 0, 0, 1};
        cur.insert(cur.end(), sc, sc + 4);
        cur.insert(cur.end(), p, p + n.size);
        has_slice |= slice;
    }
    if (has_slice) out.push_back(std::move(cur));
    return out;
}
// A short flight: disarmed on the bench, armed at 2 s, the pack sagging, the
// link's MCS stepping down and up, a Betaflight OSD line.
void fly(Model& m, double t, uint64_t now) {
    auto& b = m.backend;
    auto& f = b.flight;
    b.vrx.connected = true; b.vrx.stamp_us = now; b.vrx.frequency_mhz = 5839;
    b.vrx.mcs = t < 6 ? 8 : t < 8 ? 4 : 7;
    b.vrx.voltage_mv = 12100;
    b.link = {};
    b.link.distance_m = int(40 + 35 * t); b.link.air_power_mw = 200; b.link.video_mbps = 28.5f; b.link.link_mbps = 40;
    b.video = {now, 1920, 1080, 60, 32.f, 14.f};  // as the receiver sees its stream
    b.media.video_stamp_us = now; b.media.video_monitored = true;
    f.osd_src = 0;
    f.have_cell_v = f.have_pack_v = f.have_amps = f.have_timer = f.have_mode = f.have_lq = true;
    f.cell_v = float(4.18 - 0.05 * std::max(0.0, t - 2) - (t > 2 ? 0.25 : 0));
    f.pack_v = f.cell_v * 4;
    f.amps = t > 2 ? float(18 + 9 * std::sin(t * 2.1)) : 0.4f;
    f.arm = t >= 2 ? 1 : 0;
    f.timer_s = t >= 2 ? int(t - 2) : 0;
    f.lq_pct = 100;
    std::strcpy(f.mode, "ACRO");
    f.have_speed = f.have_alt = t > 2;
    f.speed_kmh = float(std::max(0.0, (t - 2) * 18)); f.alt_m = float(std::max(0.0, (t - 2) * 3));
    f.stamp_us = now;
    b.serial.stamp_us = now; b.serial.variant = "BTFL"; b.serial.firmware = "4.5.1";
    b.bf_grid.fill(0);
    auto text = [&](int row, int col, const char* s) { while (*s) b.bf_grid[row * 53 + col++] = uint16_t(*s++); };
    text(1, 2, "FPVOS SAMPLE");
    char line[32];
    std::snprintf(line, sizeof line, "%.2fV", double(f.cell_v));
    text(17, 2, line);
    b.hud_dx = float(0.3 * std::sin(t)); b.hud_dy = float(0.2 * std::cos(t * 0.7)); b.hud_bank = float(0.25 * std::sin(t * 0.5));
}
} // namespace

int main(int argc, char** argv) {
    if (argc != 7) { std::fprintf(stderr, "usage: %s IN OUT.mp4 FPS hevc|avc WIDTH HEIGHT\n", argv[0]); return 2; }
    const bool hevc = std::string(argv[4]) != "avc";
    const int width = std::atoi(argv[5]), height = std::atoi(argv[6]);
    const int fps = std::atoi(argv[3]);
    std::ifstream in(argv[1], std::ios::binary);
    std::vector<uint8_t> bytes((std::istreambuf_iterator<char>(in)), {});
    auto pics = pictures(bytes, hevc);
    if (pics.empty()) { std::fprintf(stderr, "no pictures\n"); return 1; }
    FILE* file = std::fopen(argv[2], "wb");
    auto* mux = MP4E_open(0, 0, file, [](int64_t offset, const void* data, size_t n, void* token) -> int {
        auto* f = static_cast<FILE*>(token);
        return fseeko(f, offset, SEEK_SET) || fwrite(data, 1, n, f) != n;
    });
    MP4E_set_full_frame_rate(mux);
    mp4_h26x_writer_t video{};
    if (mp4_h26x_write_init(&video, mux, width, height, hevc) != MP4E_STATUS_OK) { std::fprintf(stderr, "track\n"); return 1; }
    dvr::TelemetryWriter telemetry;
    telemetry.begin(argv[2]);
    Model model;
    Controller controller(model);
    const int nominal = 90000 / fps;
    uint64_t ticks = 0, now = 5000000;
    model.assume_live_video(now);
    for (size_t i = 0; i < pics.size(); ++i) {
        const double t = double(ticks) / 90000;
        now = 5000000 + ticks * 1000000 / 90000;
        fly(model, t, now);
        controller.tick(now);
        auto s = std::make_shared<media::TelemetrySample>();
        auto& v = s->values;
        const auto& b = model.backend;
        v["flight.fresh"] = 1; v["flight.cell_v"] = b.flight.cell_v; v["flight.arm"] = b.flight.arm;
        v["vrx.mcs"] = b.vrx.mcs; v["link.distance_m"] = b.link.distance_m;
        v["osd.fresh"] = b.serial.fresh(now);
        v["motion.dx"] = b.hud_dx; v["motion.dy"] = b.hud_dy; v["motion.bank_rad"] = b.hud_bank;
        v["motion.reactivity"] = model.dynamic;
        v["link.warning"] = controller.link_warning();
        s->grid = b.bf_grid;
        s->text["fc.variant"] = b.serial.variant; s->text["fc.firmware"] = b.serial.firmware;
        s->text["clock"] = "14:32";
        s->hud = hud_ipc::encode(controller.hud_data(now, true));
        if (mp4_h26x_write_nal(&video, pics[i].data(), int(pics[i].size()), nominal) != MP4E_STATUS_OK) {
            std::fprintf(stderr, "picture %zu refused\n", i); return 1;
        }
        telemetry.append(ticks * 1000000 / 90000, s);
        ticks += nominal;
    }
    telemetry.finish();
    telemetry.drain();
    MP4E_close(mux);
    mp4_h26x_write_close(&video);
    std::fclose(file);
    if (!telemetry.error().empty()) { std::fprintf(stderr, "telemetry: %s\n", telemetry.error().c_str()); return 1; }
    std::printf("%s: %zu pictures, %.2f s\n", argv[2], pics.size(), double(ticks) / 90000);
}
