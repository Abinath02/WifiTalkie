// Copies each 128-sample block of the microphone to the page, which packs 20 ms Opus frames.
class PcmTap extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch && ch.length) this.port.postMessage(ch.slice(0));
    return true;
  }
}

registerProcessor('pcm-tap', PcmTap);
