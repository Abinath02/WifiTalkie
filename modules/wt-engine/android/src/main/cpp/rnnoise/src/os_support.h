/* WifiTalkie shim (ADR-047): RNNoise v0.2's vec_neon.h includes Opus's os_support.h, which the
   RNNoise release does not ship. Only OPUS_CLEAR is used. */
#ifndef OS_SUPPORT_H
#define OS_SUPPORT_H

#include <string.h>
#include "common.h"

#ifndef OPUS_CLEAR
#define OPUS_CLEAR(dst, n) (memset((dst), 0, (n) * sizeof(*(dst))))
#endif

#endif /* OS_SUPPORT_H */
