// The receiver's HUD for the Companion's Export, compiled to WebAssembly.
//
// It is kestrel-export's drawing half (kestrel-gnd app/ascent_export.cpp),
// unchanged in what it draws: the same Model in GalleryPlayback with the
// controls hidden, the same Controller, InlineHud and View over LVGL, the same
// per-frame hud_sample() and the same clock (1 s + the picture's time). What
// the receiver does in hardware around it - decoding, GE2D composition,
// encoding - the page does with WebCodecs. The page parses the telemetry
// sidecar and hands each picture's sample here; this draws the ARGB overlay.
#include "ui_lvgl/display.hpp"
#include "ui_lvgl/hud_protocol.hpp"
#include "ui_lvgl/view.hpp"
#include "ui/preferences.hpp"
#include <algorithm>
#include <cstring>
#include <emscripten/emscripten.h>
#include <memory>
#include <string>

using namespace kestrel_ui;
namespace {
uint32_t video_ms = 0;
std::string last_error;

// One recorded sample, as the page's telemetry reader gives it.
struct Sample {
    int id = -1;
    uint64_t us = 0;
    std::vector<uint8_t> hud;
    std::array<uint16_t, 53 * 20> grid{};
    bool osd_fresh = false;
    double dx = 0, dy = 0, bank = 0;
    int warning = 0;
    std::string clock;
    bool has_clock = false;
};
struct Session {
    std::unique_ptr<Display> display;
    std::unique_ptr<Model> model;
    std::unique_ptr<Controller> controller;
    std::unique_ptr<InlineHud> hud;
    std::unique_ptr<View> view;
    // HudCache of ascent_export.cpp: the last sample shown, its bytes and
    // what they decode to (decoded again only when the bytes change).
    std::shared_ptr<const Sample> shown;
    std::vector<uint8_t> bytes;
    std::shared_ptr<const HudData> data;
    uint64_t presented = ~uint64_t(0);
    bool had_hud = false;
    std::vector<uint8_t> rgba;
};
std::unique_ptr<Session> session;
bool lvgl_ready = false;

// ascent_export.cpp hud_sample(), on the page's sample (s null: none at
// this time, telemetry.at() having found nothing fresh enough).
void hud_sample(Session& x, std::shared_ptr<const Sample> s, uint64_t us) {
    auto& b = x.model->backend;
    b.playback_position_us = us;
    b.playback_hud.reset();
    b.playback_osd_fresh = false;
    b.playback_dx = b.playback_dy = b.playback_bank = 0;
    b.playback_warning = 0;
    b.playback_clock.clear();
    if (s && s->hud.empty()) s = x.shown;
    if (!s || us < s->us || us - s->us > 2500000) return;
    if (s != x.shown) {
        x.shown = s;
        if (s->hud != x.bytes) {
            x.data = std::make_shared<HudData>(hud_ipc::decode_data(s->hud));
            x.bytes = s->hud;
        }
    }
    b.playback_hud = x.data;
    b.playback_grid = s->grid;
    b.playback_osd_fresh = s->osd_fresh;
    b.playback_dx = float(std::clamp(s->dx, -1., 1.));
    b.playback_dy = float(std::clamp(s->dy, -1., 1.));
    b.playback_bank = float(std::clamp(s->bank, -1., 1.));
    b.playback_warning = std::clamp(s->warning, 0, 2);
    if (s->has_clock) b.playback_clock = s->clock;
}
std::shared_ptr<const Sample> pending;
} // namespace

extern "C" {
EMSCRIPTEN_KEEPALIVE const char* kx_error() { return last_error.c_str(); }

// width x height: 1920x1080 or 1280x720, the assets' profile folder for it in
// the module's file system. settings: the receiver's settings file there ("" or
// "-": the receiver's defaults). vector: HUD style vector, else canopy.
EMSCRIPTEN_KEEPALIVE int kx_open(int width, int height, const char* profile, const char* settings, int vector) {
    try {
        session.reset();
        if (!lvgl_ready) {
            lv_init();
            lv_tick_set_cb([] { return video_ms; });
            lvgl_ready = true;
        }
        if (!((width == 1920 && height == 1080) || (width == 1280 && height == 720)))
            throw std::runtime_error("Export supports 720p and 1080p recordings");
        auto x = std::make_unique<Session>();
        x->display = std::make_unique<Display>(width, height, "");
        x->model = std::make_unique<Model>();
        if (settings && *settings && std::string(settings) != "-") {
            Settings file;
            file.load(settings);
            x->model->set_preferences(load_preferences(file));
        }
        auto& m = *x->model;
        m.show_hud = true;
        m.scene = SceneMode::GalleryPlayback;
        m.playback_controls_visible = false;
        m.backend.media.playing = true;
        m.backend.playback_busy = true;
        m.hud_style = vector ? "vector" : "canopy";
        x->controller = std::make_unique<Controller>(m);
        x->hud = std::make_unique<InlineHud>(width, height, profile, vector ? HudStyle::Vector : HudStyle::Canopy);
        x->view = std::make_unique<View>(*x->controller, width, height, profile, x->hud.get());
        x->rgba.resize(size_t(width) * height * 4);
        session = std::move(x);
        last_error.clear();
        return 0;
    } catch (const std::exception& e) {
        session.reset();
        last_error = e.what();
        return -1;
    }
}
EMSCRIPTEN_KEEPALIVE void kx_close() { session.reset(); }

// The next sample, before kx_frame: id identifies it (the same id: the same
// sample as before, not copied again); hud: its hud_v1 bytes (none: a snapshot
// that failed while recording); grid: 1060 Betaflight glyphs; clock null: none.
EMSCRIPTEN_KEEPALIVE void kx_sample(int id, double us, const uint8_t* hud, int hud_bytes, const uint16_t* grid,
                                    int osd_fresh, double dx, double dy, double bank, int warning,
                                    const char* clock) {
    if (pending && pending->id == id) return;
    if (session && session->shown && session->shown->id == id) { pending = session->shown; return; }
    auto s = std::make_shared<Sample>();
    s->id = id;
    s->us = uint64_t(us);
    s->hud.assign(hud, hud + std::max(0, hud_bytes));
    std::memcpy(s->grid.data(), grid, sizeof(s->grid));
    s->osd_fresh = osd_fresh;
    s->dx = dx; s->dy = dy; s->bank = bank;
    s->warning = warning;
    s->has_clock = clock != nullptr;
    if (clock) s->clock = clock;
    pending = std::move(s);
}
EMSCRIPTEN_KEEPALIVE void kx_no_sample() { pending.reset(); }

// Draws the overlay for the picture at us (the recording's microseconds) with
// the sample given last. Returns 1 when the picture changed since the last
// call (kx_pixels then holds it, RGBA, straight alpha), 0 when it did not,
// -1 on error (kx_error).
EMSCRIPTEN_KEEPALIVE int kx_frame(double at_us) {
    if (!session) { last_error = "No export session"; return -1; }
    try {
        auto& x = *session;
        const uint64_t us = uint64_t(at_us);
        hud_sample(x, pending, us);
        x.had_hud |= bool(x.model->backend.playback_hud);
        video_ms = uint32_t(1000 + us / 1000);
        x.view->update(1000000 + us);
        lv_timer_handler();
        lv_refr_now(x.display->lv_display());
        if (x.presented == x.display->presentations) return 0;
        x.presented = x.display->presentations;
        x.display->take_damage();
        // LVGL's ARGB8888 is B,G,R,A in memory; a canvas's ImageData is R,G,B,A.
        const auto& px = x.display->pixels();
        uint8_t* out = x.rgba.data();
        for (size_t i = 0; i < px.size(); ++i) {
            const uint32_t p = px[i];
            out[i * 4] = uint8_t(p >> 16);
            out[i * 4 + 1] = uint8_t(p >> 8);
            out[i * 4 + 2] = uint8_t(p);
            out[i * 4 + 3] = uint8_t(p >> 24);
        }
        return 1;
    } catch (const std::exception& e) {
        last_error = e.what();
        return -1;
    }
}
EMSCRIPTEN_KEEPALIVE uint8_t* kx_pixels() { return session ? session->rgba.data() : nullptr; }
EMSCRIPTEN_KEEPALIVE int kx_had_hud() { return session && session->had_hud; }
}
