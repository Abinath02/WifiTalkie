/* JNI bridge for RNNoise (ADR-047). One model (the weights blob, copied once and kept for the
   process lifetime because the layers point into it) and one DenoiseState per capture. */

#include <jni.h>
#include <stdlib.h>
#include <string.h>
#include <pthread.h>
#include "rnnoise.h"

#define JNI_FN(name) Java_com_abinath_wifitalkie_wtengine_engine_android_audio_RnNoise_##name

static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static void *g_blob = NULL;
static RNNModel *g_model = NULL;

JNIEXPORT jboolean JNICALL JNI_FN(nativeLoadModel)(JNIEnv *env, jclass clazz, jbyteArray blob) {
  (void)clazz;
  jboolean ok = JNI_FALSE;
  pthread_mutex_lock(&g_lock);
  if (g_model != NULL) {
    ok = JNI_TRUE;
  } else if (blob != NULL) {
    jsize len = (*env)->GetArrayLength(env, blob);
    void *copy = len > 0 ? malloc((size_t)len) : NULL;
    if (copy != NULL) {
      (*env)->GetByteArrayRegion(env, blob, 0, len, (jbyte *)copy);
      RNNModel *model = rnnoise_model_from_buffer(copy, (int)len);
      /* Parse once now so a bad blob fails here, not on the audio thread. */
      DenoiseState *probe = model != NULL ? rnnoise_create(model) : NULL;
      if (probe != NULL) {
        rnnoise_destroy(probe);
        g_blob = copy;
        g_model = model;
        ok = JNI_TRUE;
      } else {
        if (model != NULL) rnnoise_model_free(model);
        free(copy);
      }
    }
  }
  pthread_mutex_unlock(&g_lock);
  return ok;
}

JNIEXPORT jint JNICALL JNI_FN(nativeFrameSize)(JNIEnv *env, jclass clazz) {
  (void)env;
  (void)clazz;
  return rnnoise_get_frame_size();
}

JNIEXPORT jlong JNICALL JNI_FN(nativeCreate)(JNIEnv *env, jclass clazz) {
  (void)env;
  (void)clazz;
  pthread_mutex_lock(&g_lock);
  RNNModel *model = g_model;
  pthread_mutex_unlock(&g_lock);
  if (model == NULL) return 0;
  return (jlong)(intptr_t)rnnoise_create(model);
}

/* Denoises frameSize float samples (PCM16 scale) in place; returns the voice probability. */
JNIEXPORT jfloat JNICALL JNI_FN(nativeProcess)(
    JNIEnv *env, jclass clazz, jlong handle, jfloatArray frame) {
  (void)clazz;
  DenoiseState *st = (DenoiseState *)(intptr_t)handle;
  if (st == NULL || frame == NULL) return -1.0f;
  int n = rnnoise_get_frame_size();
  if ((*env)->GetArrayLength(env, frame) < n) return -1.0f;
  float buf[480];
  if (n > (int)(sizeof(buf) / sizeof(buf[0]))) return -1.0f;
  (*env)->GetFloatArrayRegion(env, frame, 0, n, buf);
  float vad = rnnoise_process_frame(st, buf, buf);
  (*env)->SetFloatArrayRegion(env, frame, 0, n, buf);
  return vad;
}

JNIEXPORT void JNICALL JNI_FN(nativeDestroy)(JNIEnv *env, jclass clazz, jlong handle) {
  (void)env;
  (void)clazz;
  DenoiseState *st = (DenoiseState *)(intptr_t)handle;
  if (st != NULL) rnnoise_destroy(st);
}
