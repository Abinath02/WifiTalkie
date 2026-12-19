// Opus with the codec that ships with iOS (and macOS, where CI tests it against packets from
// libopus, the encoder Android uses). 16 kHz in, 48 kHz out, 20 ms, mono, see `OpusConfig`.
#if os(iOS) || os(macOS)
  import AVFAudio

  private func opusFormat(rate: Int) -> AVAudioFormat? {
    var d = AudioStreamBasicDescription(
      mSampleRate: Double(rate), mFormatID: kAudioFormatOpus, mFormatFlags: 0, mBytesPerPacket: 0,
      mFramesPerPacket: UInt32(rate * OpusConfig.frameMs / 1_000), mBytesPerFrame: 0,
      mChannelsPerFrame: UInt32(OpusConfig.channels), mBitsPerChannel: 0, mReserved: 0)
    return AVAudioFormat(streamDescription: &d)
  }

  /// Feeds `input` once and then reports that there is no more for now.
  private func once(_ input: AVAudioBuffer) -> AVAudioConverterInputBlock {
    var given = false
    return { _, status in
      if given {
        status.pointee = .noDataNow
        return nil
      }
      given = true
      status.pointee = .haveData
      return input
    }
  }

  public final class AppleOpusEncoder: VoiceEncoder {
    private static let maxPacketBytes = 1_500
    private let converter: AVAudioConverter
    private let opus: AVAudioFormat
    private let pcm: AVAudioPCMBuffer

    public init?() {
      let n = OpusConfig.samplesPerFrame16k
      guard let opus = opusFormat(rate: OpusConfig.inputSampleRateHz),
        let format = AVAudioFormat(
          commonFormat: .pcmFormatFloat32, sampleRate: Double(OpusConfig.inputSampleRateHz), channels: 1,
          interleaved: false),
        let pcm = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(n)),
        let converter = AVAudioConverter(from: format, to: opus)
      else { return nil }
      converter.bitRate = OpusConfig.bitrateBps
      self.opus = opus
      self.pcm = pcm
      self.converter = converter
    }

    public func encode(_ samples: [Float]) -> [[UInt8]]? {
      guard samples.count == OpusConfig.samplesPerFrame16k, let to = pcm.floatChannelData?[0] else { return nil }
      for i in samples.indices { to[i] = max(-1, min(1, samples[i] / 32_768)) }
      pcm.frameLength = AVAudioFrameCount(samples.count)
      let feed = once(pcm)
      var packets: [[UInt8]] = []
      while true {
        let out = AVAudioCompressedBuffer(format: opus, packetCapacity: 1, maximumPacketSize: Self.maxPacketBytes)
        var error: NSError?
        let status = converter.convert(to: out, error: &error, withInputFrom: feed)
        if status == .error { return nil }
        guard out.packetCount > 0, let d = out.packetDescriptions?[0], d.mDataByteSize > 0 else { return packets }
        let start = out.data.advanced(by: Int(d.mStartOffset))
        packets.append([UInt8](UnsafeRawBufferPointer(start: start, count: Int(d.mDataByteSize))))
        if status != .haveData { return packets }
      }
    }
  }

  public final class AppleOpusDecoder: VoiceDecoder {
    /// The longest Opus packet there is: 120 ms.
    private static let maxSamples = AVAudioFrameCount(OpusConfig.decodeSampleRateHz * 120 / 1_000)
    private let converter: AVAudioConverter
    private let opus: AVAudioFormat
    private let pcm: AVAudioPCMBuffer

    public init?() {
      guard let opus = opusFormat(rate: OpusConfig.decodeSampleRateHz),
        let format = AVAudioFormat(
          commonFormat: .pcmFormatFloat32, sampleRate: Double(OpusConfig.decodeSampleRateHz), channels: 1,
          interleaved: false),
        let pcm = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: Self.maxSamples),
        let converter = AVAudioConverter(from: opus, to: format)
      else { return nil }
      self.opus = opus
      self.pcm = pcm
      self.converter = converter
    }

    public func decode(_ packet: [UInt8]) -> [Float]? {
      guard !packet.isEmpty else { return nil }
      let input = AVAudioCompressedBuffer(format: opus, packetCapacity: 1, maximumPacketSize: packet.count)
      packet.withUnsafeBytes { input.data.copyMemory(from: $0.baseAddress!, byteCount: $0.count) }
      input.byteLength = UInt32(packet.count)
      input.packetCount = 1
      input.packetDescriptions?[0] = AudioStreamPacketDescription(
        mStartOffset: 0, mVariableFramesInPacket: 0, mDataByteSize: UInt32(packet.count))
      pcm.frameLength = 0
      var error: NSError?
      let status = converter.convert(to: pcm, error: &error, withInputFrom: once(input))
      guard status != .error, let from = pcm.floatChannelData?[0] else {
        // One bad packet must not spoil the rest of the burst.
        converter.reset()
        return nil
      }
      return [Float](UnsafeBufferPointer(start: from, count: Int(pcm.frameLength)))
    }
  }
#endif
