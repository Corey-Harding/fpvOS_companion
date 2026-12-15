// The DVR's software H.265 decoder (export/hevc.js): FFmpeg's HEVC decoder,
// alone, behind a few C calls for WebAssembly. Used where the browser's own
// decoder refuses a recording (macOS's VideoToolbox rejects any picture with
// radio damage and every one that depends on it); FFmpeg's decoder goes on,
// showing what it has, as the ffmpeg tool does.
//
// One decoder at a time per module. Pictures come out as tight I420 (8-bit
// 4:2:0: what the receivers record), in a buffer that stays valid until the
// next hd_receive().
#include <string.h>
#include <libavcodec/avcodec.h>
#include <libavutil/imgutils.h>
#include <emscripten/emscripten.h>

static AVCodecContext *ctx;
static AVPacket *pkt;
static AVFrame *frame;
static uint8_t *out;
static int out_size;
static uint8_t *in;
static int in_size;
static int width, height, corrupt, format;
static double pts;

EMSCRIPTEN_KEEPALIVE void hd_close(void) {
  avcodec_free_context(&ctx);
  av_packet_free(&pkt);
  av_frame_free(&frame);
  av_freep(&out); out_size = 0;
  av_freep(&in); in_size = 0;
}

// extra: the recording's hvcC (its parameter sets). 0, or FFmpeg's error.
EMSCRIPTEN_KEEPALIVE int hd_open(const uint8_t *extra, int n) {
  hd_close();
  const AVCodec *codec = avcodec_find_decoder(AV_CODEC_ID_HEVC);
  if (!codec) return -1;
  ctx = avcodec_alloc_context3(codec);
  pkt = av_packet_alloc();
  frame = av_frame_alloc();
  if (!ctx || !pkt || !frame) return AVERROR(ENOMEM);
  if (n > 0) {
    ctx->extradata = av_mallocz(n + AV_INPUT_BUFFER_PADDING_SIZE);
    if (!ctx->extradata) return AVERROR(ENOMEM);
    memcpy(ctx->extradata, extra, n);
    ctx->extradata_size = n;
  }
  // Damaged pictures shown, not dropped; nothing refused for its errors.
  ctx->flags |= AV_CODEC_FLAG_OUTPUT_CORRUPT;
  ctx->flags2 |= AV_CODEC_FLAG2_SHOW_ALL;
  ctx->err_recognition = 0;
  ctx->thread_count = 1;
  return avcodec_open2(ctx, codec, NULL);
}

// A picture's data (as the MP4 has it: length-prefixed NAL units), with its
// time in microseconds. 0, or FFmpeg's error for this picture (decoding goes
// on with the next).
EMSCRIPTEN_KEEPALIVE int hd_send(const uint8_t *data, int n, double us) {
  if (!ctx) return -1;
  if (n + AV_INPUT_BUFFER_PADDING_SIZE > in_size) {
    av_freep(&in);
    in_size = n + AV_INPUT_BUFFER_PADDING_SIZE + (n >> 2);
    in = av_malloc(in_size);
    if (!in) { in_size = 0; return AVERROR(ENOMEM); }
  }
  memcpy(in, data, n);
  memset(in + n, 0, AV_INPUT_BUFFER_PADDING_SIZE);
  av_packet_unref(pkt);
  pkt->data = in;
  pkt->size = n;
  pkt->pts = pkt->dts = (int64_t)us;
  int r = avcodec_send_packet(ctx, pkt);
  pkt->data = NULL; pkt->size = 0;
  return r == AVERROR(EAGAIN) ? 0 : r;
}

// No more pictures: the decoder gives out the ones it holds.
EMSCRIPTEN_KEEPALIVE int hd_flush(void) {
  return ctx ? avcodec_send_packet(ctx, NULL) : -1;
}

// The next picture out: 1 (hd_out() and the getters describe it), 0 for none
// yet, or FFmpeg's error.
EMSCRIPTEN_KEEPALIVE int hd_receive(void) {
  if (!ctx) return -1;
  int r = avcodec_receive_frame(ctx, frame);
  if (r == AVERROR(EAGAIN) || r == AVERROR_EOF) return 0;
  if (r < 0) return r;
  format = frame->format;
  if (format != AV_PIX_FMT_YUV420P && format != AV_PIX_FMT_YUVJ420P) { av_frame_unref(frame); return -2; }
  width = frame->width; height = frame->height;
  corrupt = !!(frame->flags & AV_FRAME_FLAG_CORRUPT) || frame->decode_error_flags != 0;
  pts = frame->best_effort_timestamp != AV_NOPTS_VALUE ? (double)frame->best_effort_timestamp : (double)frame->pts;
  int need = width * height * 3 / 2;
  if (need > out_size) {
    av_freep(&out);
    out = av_malloc(need);
    if (!out) { out_size = 0; av_frame_unref(frame); return AVERROR(ENOMEM); }
    out_size = need;
  }
  const int cw = width / 2, ch = height / 2;
  uint8_t *y = out, *u = out + width * height, *v = u + cw * ch;
  av_image_copy_plane(y, width, frame->data[0], frame->linesize[0], width, height);
  av_image_copy_plane(u, cw, frame->data[1], frame->linesize[1], cw, ch);
  av_image_copy_plane(v, cw, frame->data[2], frame->linesize[2], cw, ch);
  av_frame_unref(frame);
  return 1;
}

EMSCRIPTEN_KEEPALIVE uint8_t *hd_out(void) { return out; }
EMSCRIPTEN_KEEPALIVE int hd_width(void) { return width; }
EMSCRIPTEN_KEEPALIVE int hd_height(void) { return height; }
EMSCRIPTEN_KEEPALIVE double hd_pts(void) { return pts; }
EMSCRIPTEN_KEEPALIVE int hd_corrupt(void) { return corrupt; }
