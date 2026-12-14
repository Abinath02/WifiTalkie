# RNNoise v0.2 (BSD-3, rnnoise/COPYING) + JNI bridge for the engine's noise suppression and
# voice activity detection (ADR-047). Weights load at runtime from the asset blob.
cmake_minimum_required(VERSION 3.22.1)
project(wt_rnnoise C)

add_library(wt_rnnoise SHARED
  wt_rnnoise_jni.c
  rnnoise/src/denoise.c
  rnnoise/src/rnn.c
  rnnoise/src/pitch.c
  rnnoise/src/kiss_fft.c
  rnnoise/src/celt_lpc.c
  rnnoise/src/nnet.c
  rnnoise/src/nnet_default.c
  rnnoise/src/parse_lpcnet_weights.c
  rnnoise/src/rnnoise_tables.c
  rnnoise/src/rnnoise_data.c
)

target_include_directories(wt_rnnoise PRIVATE rnnoise/include rnnoise/src)
target_compile_definitions(wt_rnnoise PRIVATE USE_WEIGHTS_FILE DISABLE_DEBUG_FLOAT RNNOISE_BUILD)
target_compile_options(wt_rnnoise PRIVATE -O2 -fvisibility=hidden -Wno-unused-parameter)
target_link_libraries(wt_rnnoise m)
target_link_options(wt_rnnoise PRIVATE "-Wl,-z,max-page-size=16384")
