// C bridge to RNNoise (ADR-047), the iOS twin of android/src/main/cpp/wt_rnnoise_jni.c.
#ifndef WT_RNNOISE_H
#define WT_RNNOISE_H

#include <stdbool.h>
#include <stddef.h>

// Samples per block: 10 ms at 48 kHz.
#define WT_RNNOISE_FRAME 480

// Copies and checks the weights. One model per process; further calls answer true at once.
bool wt_rnnoise_load(const void *weights, size_t length);

// One denoiser state per talk, or NULL while no model is loaded.
void *wt_rnnoise_create(void);

// Denoises WT_RNNOISE_FRAME samples (PCM16 scale) in place; returns the voice probability.
float wt_rnnoise_process(void *state, float *frame);

void wt_rnnoise_destroy(void *state);

#endif
