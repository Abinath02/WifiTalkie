#include "WtRnnoise.h"

#include <limits.h>
#include <pthread.h>
#include <stdlib.h>
#include <string.h>

#include "rnnoise.h"

static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
// Kept for the life of the process: the layers point into the weights.
static RNNModel *g_model = NULL;

bool wt_rnnoise_load(const void *weights, size_t length) {
  pthread_mutex_lock(&g_lock);
  if (g_model == NULL && weights != NULL && length > 0 && length <= INT_MAX &&
      rnnoise_get_frame_size() == WT_RNNOISE_FRAME) {
    void *copy = malloc(length);
    if (copy != NULL) {
      memcpy(copy, weights, length);
      RNNModel *model = rnnoise_model_from_buffer(copy, (int)length);
      // Parse once now, so bad weights fail here and not on the capture thread.
      DenoiseState *probe = model != NULL ? rnnoise_create(model) : NULL;
      if (probe != NULL) {
        rnnoise_destroy(probe);
        g_model = model;
      } else {
        if (model != NULL) rnnoise_model_free(model);
        free(copy);
      }
    }
  }
  bool ok = g_model != NULL;
  pthread_mutex_unlock(&g_lock);
  return ok;
}

void *wt_rnnoise_create(void) {
  pthread_mutex_lock(&g_lock);
  RNNModel *model = g_model;
  pthread_mutex_unlock(&g_lock);
  return model == NULL ? NULL : rnnoise_create(model);
}

float wt_rnnoise_process(void *state, float *frame) {
  return rnnoise_process_frame((DenoiseState *)state, frame, frame);
}

void wt_rnnoise_destroy(void *state) {
  if (state != NULL) rnnoise_destroy((DenoiseState *)state);
}
