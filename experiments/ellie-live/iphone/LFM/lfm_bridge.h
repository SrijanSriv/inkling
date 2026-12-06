// A C face for the LFM2.5-Audio runner (C++), so Swift can call it. One handle, one generation at a time.
#pragma once
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
typedef void (*lfm_text_cb)(void *ctx, const char *text);
typedef void (*lfm_audio_cb)(void *ctx, const int16_t *samples, int count);
/// Loads the four GGUF files. NULL on failure, with the reason in err.
void *lfm_open(const char *model, const char *mmproj, const char *vocoder, const char *tokenizer, int n_ctx, char *err, int err_len);
/// One turn. reset=1 starts from an empty context. wav (a whole WAV file) may be NULL; user_text may be NULL.
/// audio=0 asks for text only. Returns 0 on success.
int lfm_turn(void *h, const char *system, const uint8_t *wav, int wav_len, const char *user_text, int reset, int audio,
             int n_predict, void *ctx, lfm_text_cb on_text, lfm_audio_cb on_audio, char *err, int err_len);
/// Stops a running turn from another thread.
void lfm_stop(void *h);
int lfm_sample_rate(void *h);
void lfm_close(void *h);
#ifdef __cplusplus
}
#endif
