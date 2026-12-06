#include "lfm_bridge.h"
#include "runner.h"
#include <cstring>

using liquid::audio::Runner;

static void copy_err(char *err, int len, const char *msg) {
    if (err && len > 0) { std::strncpy(err, msg ? msg : "unknown error", len - 1); err[len - 1] = 0; }
}

void *lfm_open(const char *model, const char *mmproj, const char *vocoder, const char *tokenizer, int n_ctx, char *err, int err_len) {
    common_params p;
    p.model.path = model;
    p.mmproj.path = mmproj;
    p.vocoder.model.path = vocoder;
    p.vocoder.speaker_file = tokenizer;
    p.n_ctx = n_ctx > 0 ? n_ctx : 4096;
    p.n_gpu_layers = 99;
    // The command-line parser normally fills these; the audio decoder asserts on zero threads.
    p.cpuparams.n_threads = 4;
    p.cpuparams_batch.n_threads = 4;
    auto *r = new Runner();
    if (r->init(p) != 0) { copy_err(err, err_len, r->get_last_error()); delete r; return nullptr; }
    return r;
}

int lfm_turn(void *h, const char *system, const uint8_t *wav, int wav_len, const char *user_text, int reset, int audio,
             int n_predict, void *ctx, lfm_text_cb on_text, lfm_audio_cb on_audio, char *err, int err_len) {
    auto *r = static_cast<Runner *>(h);
    if (reset) r->reset();
    std::vector<Runner::Message> msgs;
    if (system) msgs.push_back({ "system", system, {} });
    if (wav && wav_len > 0) {
        std::vector<std::byte> bytes(reinterpret_cast<const std::byte *>(wav), reinterpret_cast<const std::byte *>(wav) + wav_len);
        msgs.push_back({ "user", mtmd_default_marker(), bytes });
    }
    if (user_text) msgs.push_back({ "user", user_text, {} });
    std::vector<mtmd_output_modality> mods = { MTMD_OUTPUT_MODALITY_TEXT };
    if (audio) mods.push_back(MTMD_OUTPUT_MODALITY_AUDIO);
    int rc = r->generate(msgs, n_predict,
        [&](const std::string &t) { if (on_text) on_text(ctx, t.c_str()); },
        [&](const std::vector<int16_t> &a) { if (on_audio && !a.empty()) on_audio(ctx, a.data(), (int)a.size()); },
        mods);
    if (rc != 0) copy_err(err, err_len, r->get_last_error());
    return rc;
}

void lfm_stop(void *h) { static_cast<Runner *>(h)->stop(); }
int lfm_sample_rate(void *h) { return static_cast<Runner *>(h)->get_output_sample_rate(); }
void lfm_close(void *h) { delete static_cast<Runner *>(h); }
